import { DurableObject } from "cloudflare:workers";
import { BLACK_CARDS, WHITE_CARDS } from "./deck.js";

const HAND_SIZE = 10;

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // WebSocket route: /ws/123456?playerId=...&name=...
    const match = url.pathname.match(/^\/ws\/(\d{6})$/);
    if (match) {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected WebSocket upgrade", { status: 426 });
      }
      const code = match[1];
      const id = env.GAME_ROOM.idFromName(code);
      const stub = env.GAME_ROOM.get(id);
      return stub.fetch(request);
    }

    // Serve static assets when deployed together via Workers Static Assets
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response("Not Found", { status: 404 });
  }
};

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.state = null;
  }

  async loadState(roomCode = "000000") {
    if (!this.state) {
      this.state = (await this.ctx.storage.get("state")) || this.createInitialState(roomCode);
    }
    return this.state;
  }

  createInitialState(roomCode) {
    return {
      roomCode,
      phase: "lobby", // lobby | playing | judging | round_end | game_over
      targetScore: 7,
      round: 0,
      hostId: null,
      czarIndex: 0,
      players: {}, // { [playerId]: { id, name, score, hand: string[], connected: boolean } }
      playerOrder: [], // string[]
      blackDeck: [],
      whiteDeck: [],
      blackDiscard: [],
      whiteDiscard: [],
      currentBlack: null, // { text, pick }
      submissions: [], // [{ id, playerId, cards: string[] }]
      lastWinner: null, // { playerId, name, cards: string[], blackCard }
      gameWinner: null // { playerId, name, score }
    };
  }

  async saveState() {
    await this.ctx.storage.put("state", this.state);
  }

  async fetch(request) {
    const url = new URL(request.url);
    const roomCode = url.pathname.split("/").pop();
    const playerId = (url.searchParams.get("playerId") || crypto.randomUUID()).slice(0, 64);
    const rawName = (url.searchParams.get("name") || "Player").trim().slice(0, 20) || "Player";

    await this.loadState(roomCode);
    if (!this.state.roomCode || this.state.roomCode === "000000") {
      this.state.roomCode = roomCode;
    }

    // Close any previous open socket for the same playerId (tab refresh / reconnect)
    for (const existing of this.ctx.getWebSockets()) {
      const att = existing.deserializeAttachment();
      if (att?.playerId === playerId) {
        try {
          existing.close(4000, "Replaced by new session");
        } catch {}
      }
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ playerId });

    // Register or reconnect player
    if (!this.state.players[playerId]) {
      this.state.players[playerId] = {
        id: playerId,
        name: rawName,
        score: 0,
        hand: [],
        connected: true
      };
      this.state.playerOrder.push(playerId);

      // Deal hand immediately if joining mid-game
      if (this.state.phase !== "lobby") {
        this.refillHand(this.state.players[playerId]);
      }
    } else {
      this.state.players[playerId].name = rawName;
      this.state.players[playerId].connected = true;
    }

    if (!this.state.hostId || !this.state.players[this.state.hostId]) {
      this.state.hostId = playerId;
    }

    await this.saveState();
    this.broadcastState();

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, rawMessage) {
    const att = ws.deserializeAttachment();
    const playerId = att?.playerId;
    if (!playerId) return;

    await this.loadState();
    if (!this.state.players[playerId]) return;

    let msg;
    try {
      msg = JSON.parse(typeof rawMessage === "string" ? rawMessage : new TextDecoder().decode(rawMessage));
    } catch {
      return;
    }

    switch (msg.type) {
      case "SET_TARGET_SCORE": {
        if (playerId !== this.state.hostId || this.state.phase !== "lobby") return;
        const val = Number(msg.targetScore);
        if ([5, 7, 10, 15].includes(val)) {
          this.state.targetScore = val;
          await this.saveState();
          this.broadcastState();
        }
        break;
      }

      case "START_GAME": {
        if (playerId !== this.state.hostId || this.state.phase !== "lobby") return;
        if (this.state.playerOrder.length < 2) {
          this.sendError(ws, "Need at least 2 players to start.");
          return;
        }
        this.startNewGame();
        await this.saveState();
        this.broadcastState();
        break;
      }

      case "SUBMIT_CARDS": {
        if (this.state.phase !== "playing") return;
        const czarId = this.getCzarId();
        if (playerId === czarId) return;
        if (this.state.submissions.some((s) => s.playerId === playerId)) return;

        const player = this.state.players[playerId];
        const indices = Array.isArray(msg.indices) ? msg.indices : [];
        const required = this.state.currentBlack?.pick || 1;

        if (indices.length !== required) return;
        const unique = new Set(indices);
        if (unique.size !== required) return;
        if (indices.some((i) => !Number.isInteger(i) || i < 0 || i >= player.hand.length)) return;

        // Preserve player's chosen card order for Pick 2 prompts
        const chosenCards = indices.map((i) => player.hand[i]);

        // Remove chosen cards from hand (descending index order)
        [...indices].sort((a, b) => b - a).forEach((i) => player.hand.splice(i, 1));

        this.state.submissions.push({
          id: crypto.randomUUID(),
          playerId,
          cards: chosenCards
        });

        this.checkAdvanceToJudging();
        await this.saveState();
        this.broadcastState();
        break;
      }

      case "FORCE_JUDGING": {
        if (this.state.phase !== "playing") return;
        const czarId = this.getCzarId();
        if (playerId !== this.state.hostId && playerId !== czarId) return;
        if (this.state.submissions.length === 0) return;

        this.state.submissions = shuffle(this.state.submissions);
        this.state.phase = "judging";
        await this.saveState();
        this.broadcastState();
        break;
      }

      case "PICK_WINNER": {
        if (this.state.phase !== "judging") return;
        const czarId = this.getCzarId();
        if (playerId !== czarId) return;

        const winningSub = this.state.submissions.find((s) => s.id === msg.submissionId);
        if (!winningSub) return;

        const winner = this.state.players[winningSub.playerId];
        if (winner) {
          winner.score += 1;
        }

        // Discard played cards
        for (const sub of this.state.submissions) {
          this.state.whiteDiscard.push(...sub.cards);
        }
        if (this.state.currentBlack) {
          this.state.blackDiscard.push(this.state.currentBlack);
        }

        this.state.lastWinner = {
          playerId: winningSub.playerId,
          name: winner ? winner.name : "Unknown",
          cards: winningSub.cards,
          blackCard: this.state.currentBlack
        };

        if (winner && winner.score >= this.state.targetScore) {
          this.state.gameWinner = {
            playerId: winner.id,
            name: winner.name,
            score: winner.score
          };
          this.state.phase = "game_over";
        } else {
          this.state.phase = "round_end";
        }

        await this.saveState();
        this.broadcastState();
        break;
      }

      case "NEXT_ROUND": {
        if (this.state.phase !== "round_end") return;
        const czarId = this.getCzarId();
        if (playerId !== this.state.hostId && playerId !== czarId) return;

        this.startNextRound();
        await this.saveState();
        this.broadcastState();
        break;
      }

      case "PLAY_AGAIN": {
        if (playerId !== this.state.hostId) return;
        this.startNewGame();
        await this.saveState();
        this.broadcastState();
        break;
      }

      case "KICK_PLAYER": {
        if (playerId !== this.state.hostId) return;
        const targetId = msg.targetId;
        if (!targetId || targetId === playerId || !this.state.players[targetId]) return;
        this.removePlayer(targetId);
        await this.saveState();
        this.broadcastState();
        break;
      }

      case "LEAVE_ROOM": {
        this.removePlayer(playerId);
        await this.saveState();
        this.broadcastState();
        try {
          ws.close(1000, "Left room");
        } catch {}
        break;
      }
    }
  }

  async webSocketClose(ws) {
    await this.handleDisconnect(ws);
  }

  async webSocketError(ws) {
    await this.handleDisconnect(ws);
  }

  async handleDisconnect(ws) {
    const att = ws.deserializeAttachment();
    const playerId = att?.playerId;
    if (!playerId) return;

    await this.loadState();
    const player = this.state.players[playerId];
    if (!player) return;

    // Check if another active socket still belongs to this player
    const stillOpen = this.ctx.getWebSockets().some((s) => {
      if (s === ws) return false;
      return s.deserializeAttachment()?.playerId === playerId;
    });

    if (!stillOpen) {
      player.connected = false;
      this.reassignHostIfNeeded();
      await this.saveState();
      this.broadcastState();
    }
  }

  removePlayer(targetId) {
    const player = this.state.players[targetId];
    if (!player) return;

    this.state.whiteDiscard.push(...player.hand);
    delete this.state.players[targetId];
    this.state.playerOrder = this.state.playerOrder.filter((id) => id !== targetId);
    this.state.submissions = this.state.submissions.filter((s) => s.playerId !== targetId);

    // Close their sockets
    for (const sock of this.ctx.getWebSockets()) {
      if (sock.deserializeAttachment()?.playerId === targetId) {
        try {
          sock.close(4001, "Removed from room");
        } catch {}
      }
    }

    if (this.state.playerOrder.length === 0) {
      this.state = this.createInitialState(this.state.roomCode);
      return;
    }

    this.state.czarIndex = this.state.czarIndex % this.state.playerOrder.length;
    this.reassignHostIfNeeded();

    if (this.state.phase === "playing") {
      this.checkAdvanceToJudging();
    }
  }

  reassignHostIfNeeded() {
    const currentHost = this.state.players[this.state.hostId];
    if (currentHost && currentHost.connected) return;
    const nextConnected = this.state.playerOrder.find((id) => this.state.players[id]?.connected);
    if (nextConnected) {
      this.state.hostId = nextConnected;
    } else if (this.state.playerOrder.length > 0) {
      this.state.hostId = this.state.playerOrder[0];
    }
  }

  getCzarId() {
    if (this.state.playerOrder.length === 0) return null;
    return this.state.playerOrder[this.state.czarIndex % this.state.playerOrder.length];
  }

  drawBlackCard() {
    if (this.state.blackDeck.length === 0) {
      this.state.blackDeck = shuffle(
        this.state.blackDiscard.length > 0 ? this.state.blackDiscard : BLACK_CARDS
      );
      this.state.blackDiscard = [];
    }
    return this.state.blackDeck.pop();
  }

  drawWhiteCard() {
    if (this.state.whiteDeck.length === 0) {
      this.state.whiteDeck = shuffle(
        this.state.whiteDiscard.length > 0 ? this.state.whiteDiscard : WHITE_CARDS
      );
      this.state.whiteDiscard = [];
    }
    return this.state.whiteDeck.pop();
  }

  refillHand(player) {
    while (player.hand.length < HAND_SIZE) {
      player.hand.push(this.drawWhiteCard());
    }
  }

  startNewGame() {
    this.state.blackDeck = shuffle(BLACK_CARDS);
    this.state.whiteDeck = shuffle(WHITE_CARDS);
    this.state.blackDiscard = [];
    this.state.whiteDiscard = [];
    this.state.round = 1;
    this.state.czarIndex = 0;
    this.state.submissions = [];
    this.state.lastWinner = null;
    this.state.gameWinner = null;

    for (const id of this.state.playerOrder) {
      const p = this.state.players[id];
      p.score = 0;
      p.hand = [];
      this.refillHand(p);
    }

    this.state.currentBlack = this.drawBlackCard();
    this.state.phase = "playing";
  }

  startNextRound() {
    this.state.round += 1;
    this.state.czarIndex = (this.state.czarIndex + 1) % this.state.playerOrder.length;
    this.state.submissions = [];
    this.state.lastWinner = null;

    for (const id of this.state.playerOrder) {
      this.refillHand(this.state.players[id]);
    }

    this.state.currentBlack = this.drawBlackCard();
    this.state.phase = "playing";
  }

  checkAdvanceToJudging() {
    const czarId = this.getCzarId();
    const eligiblePlayers = this.state.playerOrder.filter(
      (id) => id !== czarId && this.state.players[id]?.connected
    );
    const submittedIds = new Set(this.state.submissions.map((s) => s.playerId));
    const allSubmitted =
      eligiblePlayers.length > 0 && eligiblePlayers.every((id) => submittedIds.has(id));

    if (allSubmitted) {
      this.state.submissions = shuffle(this.state.submissions);
      this.state.phase = "judging";
    }
  }

  sendError(ws, message) {
    try {
      ws.send(JSON.stringify({ type: "ERROR", message }));
    } catch {}
  }

  buildClientState(viewerId) {
    const czarId = this.getCzarId();
    const submittedSet = new Set(this.state.submissions.map((s) => s.playerId));
    const viewer = this.state.players[viewerId];

    const players = this.state.playerOrder.map((id) => {
      const p = this.state.players[id];
      return {
        id: p.id,
        name: p.name,
        score: p.score,
        connected: p.connected,
        isHost: p.id === this.state.hostId,
        isCzar: this.state.phase !== "lobby" && p.id === czarId,
        hasSubmitted: submittedSet.has(p.id)
      };
    });

    const revealSubmissions = this.state.phase === "judging" || this.state.phase === "round_end";

    return {
      type: "STATE",
      state: {
        roomCode: this.state.roomCode,
        phase: this.state.phase,
        targetScore: this.state.targetScore,
        round: this.state.round,
        hostId: this.state.hostId,
        czarId,
        me: viewer
          ? {
              id: viewer.id,
              name: viewer.name,
              hand: viewer.hand,
              hasSubmitted: submittedSet.has(viewer.id),
              isHost: viewer.id === this.state.hostId,
              isCzar: this.state.phase !== "lobby" && viewer.id === czarId
            }
          : null,
        players,
        currentBlack: this.state.currentBlack,
        submissionCount: this.state.submissions.length,
        expectedSubmissions: players.filter((p) => !p.isCzar && p.connected).length,
        submissions: revealSubmissions
          ? this.state.submissions.map((s) => ({
              id: s.id,
              cards: s.cards,
              // Only expose authors after Czar picks a winner
              authorName:
                this.state.phase === "round_end"
                  ? this.state.players[s.playerId]?.name || "Unknown"
                  : null
            }))
          : [],
        lastWinner: this.state.lastWinner,
        gameWinner: this.state.gameWinner
      }
    };
  }

  broadcastState() {
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment();
      if (!att?.playerId) continue;
      try {
        ws.send(JSON.stringify(this.buildClientState(att.playerId)));
      } catch {}
    }
  }
}