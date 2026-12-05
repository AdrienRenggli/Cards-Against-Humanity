// Leave empty when deploying static assets + Worker together.
// If hosting index.html separately (e.g. GitHub Pages), set to "https://your-worker.your-subdomain.workers.dev"
const WORKER_ORIGIN = "https://cards-against-humanity.adrien-renggli.workers.dev";

const CARD_MARK_SVG = (inverted = false) => `
  <svg width="20" height="16" viewBox="0 0 24 20" fill="none" aria-hidden="true">
    <rect x="1" y="4" width="11" height="14" rx="2" transform="rotate(-10 1 4)" fill="${inverted ? "#000" : "#fff"}" stroke="${inverted ? "#fff" : "#000"}" stroke-width="1.6"/>
    <rect x="6" y="2" width="11" height="14" rx="2" fill="${inverted ? "#fff" : "#000"}" stroke="${inverted ? "#fff" : "#000"}" stroke-width="1.6"/>
    <rect x="11" y="3" width="11" height="14" rx="2" transform="rotate(10 11 3)" fill="${inverted ? "#000" : "#fff"}" stroke="${inverted ? "#fff" : "#000"}" stroke-width="1.6"/>
  </svg>
`;

// Per-tab Player Identity (survives refresh, isolated across tabs)
const STORAGE_ID_KEY = "cah_player_id";
const STORAGE_NAME_KEY = "cah_player_name";
let playerId = sessionStorage.getItem(STORAGE_ID_KEY);
if (!playerId) {
  playerId = crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now();
  sessionStorage.setItem(STORAGE_ID_KEY, playerId);
}

const store = {
  name: localStorage.getItem(STORAGE_NAME_KEY) || "",
  codeInput: new URLSearchParams(location.search).get("room") || "",
  ws: null,
  connected: false,
  reconnecting: false,
  roomCode: null,
  game: null,
  selectedIndices: [],
  manualLeave: false
};

let reconnectTimer = null;
let toastTimer = null;

/* ---------------- Utilities ---------------- */

function showToast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2400);
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatBlackText(text) {
  return escapeHtml(text).replace(/_/g, '<span class="blank-line"></span>');
}

function generateSixDigitCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(label);
  } catch {
    showToast(text);
  }
}

/* ---------------- WebSocket & Room Connection ---------------- */

function getWsUrl(code, name) {
  let base;
  if (WORKER_ORIGIN) {
    base = WORKER_ORIGIN.replace(/^http/i, "ws").replace(/\/$/, "");
  } else {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    base = `${proto}//${location.host}`;
  }
  const params = new URLSearchParams({ playerId, name });
  return `${base}/ws/${code}?${params.toString()}`;
}

function connectToRoom(code) {
  const cleanName = store.name.trim().slice(0, 20);
  if (!cleanName) {
    showToast("Enter your name first.");
    return;
  }
  if (!/^\d{6}$/.test(code)) {
    showToast("Enter a valid 6-digit room code.");
    return;
  }

  localStorage.setItem(STORAGE_NAME_KEY, cleanName);
  store.roomCode = code;
  store.manualLeave = false;
  store.selectedIndices = [];

  // Update shareable URL
  const url = new URL(location.href);
  url.searchParams.set("room", code);
  history.replaceState({}, "", url.toString());

  openSocket();
  render();
}

function openSocket() {
  if (store.ws) {
    try { store.ws.close(); } catch {}
  }
  clearTimeout(reconnectTimer);

  const ws = new WebSocket(getWsUrl(store.roomCode, store.name.trim()));
  store.ws = ws;

  ws.onopen = () => {
    store.connected = true;
    store.reconnecting = false;
    render();
  };

  ws.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data);
      if (msg.type === "STATE") {
        const prevRound = store.game?.round;
        const prevPhase = store.game?.phase;
        store.game = msg.state;
        if (prevRound !== msg.state.round || prevPhase !== msg.state.phase) {
          store.selectedIndices = [];
        }
        render();
      } else if (msg.type === "ERROR") {
        showToast(msg.message);
      }
    } catch {}
  };

  ws.onclose = (ev) => {
    store.connected = false;
    if (store.manualLeave || ev.code === 4001) {
      if (ev.code === 4001) showToast("You were removed from the room.");
      resetToHome();
      return;
    }
    if (ev.code === 4000) {
      showToast("Connected in another tab.");
      render();
      return;
    }

    if (store.roomCode) {
      store.reconnecting = true;
      render();
      reconnectTimer = setTimeout(openSocket, 2000);
    }
  };
}

function send(payload) {
  if (store.ws && store.ws.readyState === WebSocket.OPEN) {
    store.ws.send(JSON.stringify(payload));
  }
}

function resetToHome() {
  clearTimeout(reconnectTimer);
  store.roomCode = null;
  store.game = null;
  store.connected = false;
  store.reconnecting = false;
  store.selectedIndices = [];
  const url = new URL(location.href);
  url.searchParams.delete("room");
  history.replaceState({}, "", url.toString());
  render();
}

function leaveRoom() {
  store.manualLeave = true;
  send({ type: "LEAVE_ROOM" });
  if (store.ws) {
    try { store.ws.close(); } catch {}
  }
  resetToHome();
}

/* ---------------- Game Actions ---------------- */

function toggleCardSelection(index) {
  const g = store.game;
  if (!g || g.phase !== "playing" || !g.me || g.me.isCzar || g.me.hasSubmitted) return;

  const pick = g.currentBlack?.pick || 1;
  const pos = store.selectedIndices.indexOf(index);

  if (pos !== -1) {
    store.selectedIndices.splice(pos, 1);
  } else if (pick === 1) {
    store.selectedIndices = [index];
  } else if (store.selectedIndices.length < pick) {
    store.selectedIndices.push(index);
  } else {
    store.selectedIndices.shift();
    store.selectedIndices.push(index);
  }
  render();
}

/* ---------------- View Templates ---------------- */

function renderBlackCard(card) {
  if (!card) return "";
  const pickBadge =
    card.pick > 1
      ? `<span class="pick-badge">PICK <span class="pick-circle">${card.pick}</span></span>`
      : "";
  return `
    <div class="cah-card black">
      <div class="card-text">${formatBlackText(card.text)}</div>
      <div class="card-footer">
        <span class="card-mark">${CARD_MARK_SVG(true)} CARDS AGAINST HUMANITY</span>
        ${pickBadge}
      </div>
    </div>
  `;
}

function renderWhiteCard(text, opts = {}) {
  const { selectable = false, selectedOrder = 0, index = -1 } = opts;
  const cls = [
    "cah-card",
    "white",
    selectable ? "selectable" : "",
    selectedOrder > 0 ? "selected" : ""
  ].join(" ");
  const badge = selectedOrder > 0 ? `<span class="pick-order-badge">${selectedOrder}</span>` : "";
  const attr = selectable ? `data-card-index="${index}"` : "";
  return `
    <div class="${cls}" ${attr}>
      ${badge}
      <div class="card-text">${escapeHtml(text)}</div>
      <div class="card-footer">
        <span class="card-mark">${CARD_MARK_SVG(false)} CAH</span>
      </div>
    </div>
  `;
}

function renderTopbar() {
  const inRoom = Boolean(store.roomCode);
  return `
    <header class="topbar">
      <div class="brand">
        ${CARD_MARK_SVG(true)}
        <span>Cards Against Humanity</span>
      </div>
      ${
        inRoom
          ? `
        <div class="topbar-right">
          <button class="room-pill" id="copyCodeTopBtn" title="Copy room code">
            <span class="status-dot ${store.connected ? "" : "offline"}"></span>
            <span>${store.roomCode}</span>
          </button>
          <button class="icon-btn" id="leaveBtn">Leave</button>
        </div>
      `
          : ""
      }
    </header>
  `;
}

function renderHome() {
  return `
    ${renderTopbar()}
    <div class="home-wrap">
      <div class="home-stack">
        <div class="home-grid">
          <div class="hero-card">
            <div>
              <div class="hero-title">Cards<br>Against<br>Humanity.</div>
              <p class="hero-sub">A party game for horrible people. Play on your own phone, synced live across any room.</p>
            </div>
            <div class="card-mark">${CARD_MARK_SVG(true)} REAL-TIME MULTIPLAYER</div>
          </div>

          <div class="entry-panel">
            <div>
              <label class="field-label" for="nameInput">Your Name</label>
              <input id="nameInput" class="text-input" type="text" maxlength="20" placeholder="e.g. Alex" value="${escapeHtml(store.name)}" />
            </div>

            <div>
              <button id="createRoomBtn" class="btn btn-black">Create New Pool</button>
            </div>

            <div class="divider">or join with code</div>

            <div>
              <label class="field-label" for="codeInput">6-Digit Pool Code</label>
              <input id="codeInput" class="text-input code-input" type="text" inputmode="numeric" maxlength="6" placeholder="000000" value="${escapeHtml(store.codeInput)}" />
            </div>

            <button id="joinRoomBtn" class="btn btn-white">Join Pool</button>
          </div>
        </div>

        <aside class="disclaimer-card" aria-label="Disclaimer and content warning">
          <div class="disclaimer-title">Disclaimer &amp; Content Warning</div>
          <ul class="disclaimer-list">
            <li>
              <strong>No Affiliation:</strong> This is an independent, non-commercial fan project. I am in no way affiliated with, endorsed by, or sponsored by Cards Against Humanity LLC. Visit their official website at <a href="https://www.cardsagainsthumanity.com/" target="_blank" rel="noopener noreferrer">cardsagainsthumanity.com</a>.
            </li>
            <li>
              <strong>Mature Content &amp; Language:</strong> Like the original game, the cards in this project cover sensitive, offensive, and taboo topics and include explicit, harsh language. It is intended strictly for adult players who are comfortable with dark humor.
            </li>
            <li>
              <strong>Support the Real Company:</strong> Cards Against Humanity is genuinely a great company&mdash;if you enjoy the game, please support them by buying an official copy from <a href="https://www.cardsagainsthumanity.com/" target="_blank" rel="noopener noreferrer">cardsagainsthumanity.com</a>. They also make a free print-and-play PDF of the game available for anyone to download, and their official website links to free online versions as well.
            </li>
          </ul>
        </aside>
      </div>
    </div>
  `;
}

function renderLobby(g) {
  const isHost = g.me?.isHost;
  const canStart = g.players.length >= 2;
  const inviteUrl = `${location.origin}${location.pathname}?room=${g.roomCode}`;

  return `
    <div class="lobby-card">
      <div class="code-banner">
        <div class="code-banner-label">Pool Code</div>
        <div class="code-banner-value">${g.roomCode}</div>
        <div class="copy-row">
          <button class="copy-chip" id="copyCodeBtn">Copy Code</button>
          <button class="copy-chip" id="copyLinkBtn" data-url="${escapeHtml(inviteUrl)}">Copy Invite Link</button>
        </div>
      </div>

      <label class="field-label">Points to Win</label>
      <div class="score-pills">
        ${[5, 7, 10, 15]
          .map(
            (n) => `
          <button class="score-pill ${g.targetScore === n ? "active" : ""}" data-target="${n}" ${!isHost ? "disabled" : ""}>
            ${n}
          </button>
        `
          )
          .join("")}
      </div>

      <label class="field-label">Players (${g.players.length})</label>
      <ul class="player-list">
        ${g.players
          .map(
            (p) => `
          <li class="player-row">
            <div class="player-meta">
              <span class="status-dot ${p.connected ? "" : "offline"}"></span>
              <span>${escapeHtml(p.name)}${p.id === g.me?.id ? " (You)" : ""}</span>
              ${p.isHost ? '<span class="tag">Host</span>' : ""}
            </div>
            ${
              isHost && p.id !== g.me?.id
                ? `<button class="kick-btn" data-kick="${p.id}">Remove</button>`
                : ""
            }
          </li>
        `
          )
          .join("")}
      </ul>

      ${
        isHost
          ? `<button id="startGameBtn" class="btn btn-black" ${!canStart ? "disabled" : ""}>
              ${canStart ? "Start Game" : "Waiting for players (2+ needed)"}
            </button>`
          : `<p class="phase-banner">Waiting for the host to start the game…</p>`
      }
    </div>
  `;
}

function renderScoreboard(g) {
  return `
    <div class="scoreboard">
      ${g.players
        .map(
          (p) => `
        <div class="score-chip ${p.isCzar ? "czar" : ""} ${!p.connected ? "dim" : ""}">
          <span>${escapeHtml(p.name)}${p.isCzar ? " · CZAR" : ""}</span>
          ${g.phase === "playing" && !p.isCzar && p.hasSubmitted ? "<span>✓</span>" : ""}
          <span class="score-num">${p.score}</span>
        </div>
      `
        )
        .join("")}
    </div>
  `;
}

function renderGameBody(g) {
  const czar = g.players.find((p) => p.id === g.czarId);
  const czarName = czar ? escapeHtml(czar.name) : "Card Czar";
  const pick = g.currentBlack?.pick || 1;

  if (g.phase === "game_over" && g.gameWinner) {
    return `
      ${renderScoreboard(g)}
      <div class="winner-box">
        <div class="code-banner-label">Most Horrible Person</div>
        <h1>${escapeHtml(g.gameWinner.name)}</h1>
        <p style="color:#b5b5b5;font-weight:600;margin-bottom:24px;">Won with ${g.gameWinner.score} Awesome Points</p>
        ${
          g.me?.isHost
            ? `<button id="playAgainBtn" class="btn btn-white">Play Again</button>`
            : `<p style="font-size:13px;color:#888;">Waiting for host to start a rematch…</p>`
        }
      </div>
    `;
  }

  let banner = "";
  let content = "";
  let dock = "";

  if (g.phase === "playing") {
    if (g.me?.isCzar) {
      banner = `Round ${g.round} · <strong>You are the Card Czar.</strong> Waiting for answers (${g.submissionCount}/${g.expectedSubmissions}).`;
      content = `<p class="phase-banner" style="margin-top:24px;">Sit back while everyone picks their worst cards.</p>`;
      if (g.submissionCount > 0) {
        dock = `
          <div class="action-dock">
            <div class="action-dock-inner">
              <button id="forceJudgeBtn" class="btn btn-white">Reveal Early (${g.submissionCount} in)</button>
            </div>
          </div>
        `;
      }
    } else if (g.me?.hasSubmitted) {
      banner = `Round ${g.round} · <strong>Card locked in.</strong> Waiting for others (${g.submissionCount}/${g.expectedSubmissions}).`;
      content = `<p class="phase-banner" style="margin-top:24px;"><strong>${czarName}</strong> will judge once everyone submits.</p>`;
    } else {
      banner = `Round ${g.round} · <strong>${czarName}</strong> is the Card Czar. Pick <strong>${pick}</strong> card${pick > 1 ? "s" : ""}.`;
      content = `
        <div class="section-head">
          <span class="section-title">Your Hand (${g.me.hand.length})</span>
          <span class="section-title">${store.selectedIndices.length} / ${pick} selected</span>
        </div>
        <div class="cards-grid">
          ${g.me.hand
            .map((txt, idx) => {
              const selPos = store.selectedIndices.indexOf(idx);
              return renderWhiteCard(txt, {
                selectable: true,
                selectedOrder: selPos === -1 ? 0 : selPos + 1,
                index: idx
              });
            })
            .join("")}
        </div>
      `;
      dock = `
        <div class="action-dock">
          <div class="action-dock-inner">
            <button id="submitCardsBtn" class="btn btn-black" ${store.selectedIndices.length !== pick ? "disabled" : ""}>
              Submit ${pick > 1 ? `${pick} Cards` : "Card"}
            </button>
          </div>
        </div>
      `;
    }
  } else if (g.phase === "judging") {
    banner = g.me?.isCzar
      ? `Round ${g.round} · <strong>Tap the funniest answer</strong> to crown the winner.`
      : `Round ${g.round} · <strong>${czarName}</strong> is judging the submissions…`;

    content = `
      <div class="section-head">
        <span class="section-title">Submissions (${g.submissions.length})</span>
      </div>
      <div class="submissions-grid">
        ${g.submissions
          .map(
            (sub) => `
          <div class="submission-group ${g.me?.isCzar ? "judgeable" : ""}" ${g.me?.isCzar ? `data-win-sub="${sub.id}"` : ""}>
            ${sub.cards.map((c) => renderWhiteCard(c)).join("")}
          </div>
        `
          )
          .join("")}
      </div>
    `;
  } else if (g.phase === "round_end") {
    const w = g.lastWinner;
    banner = `<strong>${escapeHtml(w?.name || "Someone")}</strong> won Round ${g.round}!`;
    content = `
      <div class="section-head">
        <span class="section-title">Round Results</span>
      </div>
      <div class="submissions-grid">
        ${g.submissions
          .map((sub) => {
            const isWinner = w && JSON.stringify(sub.cards) === JSON.stringify(w.cards) && sub.authorName === w.name;
            return `
              <div class="submission-group ${isWinner ? "winner" : ""}">
                ${sub.cards.map((c) => renderWhiteCard(c)).join("")}
                <div class="submission-author">${isWinner ? "★ " : ""}${escapeHtml(sub.authorName || "")}</div>
              </div>
            `;
          })
          .join("")}
      </div>
    `;
    if (g.me?.isHost || g.me?.isCzar) {
      dock = `
        <div class="action-dock">
          <div class="action-dock-inner">
            <button id="nextRoundBtn" class="btn btn-black">Next Round</button>
          </div>
        </div>
      `;
    }
  }

  return `
    ${renderScoreboard(g)}
    <div class="stage">
      ${renderBlackCard(g.currentBlack)}
      <div class="phase-banner">${banner}</div>
    </div>
    ${content}
    ${dock}
  `;
}

/* ---------------- Render & Event Binding ---------------- */

function render() {
  const app = document.getElementById("app");

  if (!store.roomCode) {
    app.innerHTML = renderHome();
    bindHomeEvents();
    return;
  }

  if (!store.game) {
    app.innerHTML = `
      ${renderTopbar()}
      <main class="main">
        <p class="phase-banner" style="margin-top:60px;">Connecting to pool <strong>${store.roomCode}</strong>…</p>
      </main>
    `;
    bindTopbarEvents();
    return;
  }

  app.innerHTML = `
    ${renderTopbar()}
    <main class="main">
      ${store.game.phase === "lobby" ? renderLobby(store.game) : renderGameBody(store.game)}
    </main>
  `;

  bindTopbarEvents();
  bindRoomEvents();
}

function bindHomeEvents() {
  const nameInput = document.getElementById("nameInput");
  const codeInput = document.getElementById("codeInput");

  nameInput.addEventListener("input", (e) => (store.name = e.target.value));
  codeInput.addEventListener("input", (e) => {
    e.target.value = e.target.value.replace(/\D/g, "").slice(0, 6);
    store.codeInput = e.target.value;
  });

  document.getElementById("createRoomBtn").addEventListener("click", () => {
    connectToRoom(generateSixDigitCode());
  });

  document.getElementById("joinRoomBtn").addEventListener("click", () => {
    connectToRoom(store.codeInput.trim());
  });

  codeInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") connectToRoom(store.codeInput.trim());
  });
}

function bindTopbarEvents() {
  const copyTop = document.getElementById("copyCodeTopBtn");
  if (copyTop) {
    copyTop.addEventListener("click", () => copyText(store.roomCode, `Copied code ${store.roomCode}`));
  }
  const leaveBtn = document.getElementById("leaveBtn");
  if (leaveBtn) {
    leaveBtn.addEventListener("click", leaveRoom);
  }
}

function bindRoomEvents() {
  const copyCodeBtn = document.getElementById("copyCodeBtn");
  if (copyCodeBtn) {
    copyCodeBtn.addEventListener("click", () => copyText(store.roomCode, `Copied code ${store.roomCode}`));
  }

  const copyLinkBtn = document.getElementById("copyLinkBtn");
  if (copyLinkBtn) {
    copyLinkBtn.addEventListener("click", () => copyText(copyLinkBtn.dataset.url, "Invite link copied!"));
  }

  document.querySelectorAll("[data-target]").forEach((btn) => {
    btn.addEventListener("click", () => {
      send({ type: "SET_TARGET_SCORE", targetScore: Number(btn.dataset.target) });
    });
  });

  document.querySelectorAll("[data-kick]").forEach((btn) => {
    btn.addEventListener("click", () => {
      send({ type: "KICK_PLAYER", targetId: btn.dataset.kick });
    });
  });

  const startGameBtn = document.getElementById("startGameBtn");
  if (startGameBtn) {
    startGameBtn.addEventListener("click", () => send({ type: "START_GAME" }));
  }

  document.querySelectorAll("[data-card-index]").forEach((card) => {
    card.addEventListener("click", () => toggleCardSelection(Number(card.dataset.cardIndex)));
  });

  const submitCardsBtn = document.getElementById("submitCardsBtn");
  if (submitCardsBtn) {
    submitCardsBtn.addEventListener("click", () => {
      send({ type: "SUBMIT_CARDS", indices: store.selectedIndices });
    });
  }

  const forceJudgeBtn = document.getElementById("forceJudgeBtn");
  if (forceJudgeBtn) {
    forceJudgeBtn.addEventListener("click", () => send({ type: "FORCE_JUDGING" }));
  }

  document.querySelectorAll("[data-win-sub]").forEach((el) => {
    el.addEventListener("click", () => {
      send({ type: "PICK_WINNER", submissionId: el.dataset.winSub });
    });
  });

  const nextRoundBtn = document.getElementById("nextRoundBtn");
  if (nextRoundBtn) {
    nextRoundBtn.addEventListener("click", () => send({ type: "NEXT_ROUND" }));
  }

  const playAgainBtn = document.getElementById("playAgainBtn");
  if (playAgainBtn) {
    playAgainBtn.addEventListener("click", () => send({ type: "PLAY_AGAIN" }));
  }
}

render();