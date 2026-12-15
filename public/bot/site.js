/* Growpefy website assistant: the chat bubble on a store's website. Loaded with
   <script src="https://growpefy.com/bot/site.js" data-store="ID" defer></script>. Lives in a shadow root so the
   theme's CSS never touches it. */
(function () {
  if (window.__gpBot) return;
  window.__gpBot = true;
  var me = document.currentScript || document.querySelector('script[src*="/bot/site.js"]');
  if (!me) return;
  var STORE = me.getAttribute("data-store");
  var API = new URL(me.src).origin + "/api/site-bot";
  var KEY = "gpbot:" + STORE;
  function load(k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
  function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  var state = load(KEY, null) || {};
  if (!state.chat) state.chat = (Math.random().toString(36).slice(2) + Date.now().toString(36)).slice(0, 24);
  // An old chat (2+ days) starts fresh
  if (state.at && Date.now() - state.at > 2 * 86400000) { state.msgs = []; state.chat = (Math.random().toString(36).slice(2) + Date.now().toString(36)).slice(0, 24); }
  state.msgs = state.msgs || [];

  fetch(API + "?store=" + encodeURIComponent(STORE)).then(function (r) { return r.json(); }).then(function (cfg) {
    if (cfg && cfg.on) start(cfg);
  }).catch(function () {});

  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
  function fmt(s) {
    var h = esc(s);
    h = h.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>").replace(/\*([^*\n]+)\*/g, "<b>$1</b>");
    // A product photo: an image address shows as the picture
    var IMG = /^https?:\/\/[^\s<]+\.(?:jpe?g|png|webp|gif)(?:\?[^\s<]*)?$/i;
    var pics = [];
    h = h.replace(/(https?:\/\/[^\s<)]+)/g, function (u) {
      if (!IMG.test(u)) return u;
      pics.push(u);
      return "\u0000" + (pics.length - 1) + "\u0000";
    });
    h = h.replace(/(https?:\/\/[^\s<)]+)/g, function (u) {
      var label = /\/products\//.test(u) ? "View product" : /\/c\//.test(u) ? "Open checkout" : /\/pages\//.test(u) ? "Read more" : u.replace(/^https?:\/\//, "").slice(0, 40);
      return '<a href="' + u + '" target="_top">' + label + " →</a>";
    });
    h = h.replace(/\u0000(\d+)\u0000/g, function (_, i) {
      return '<img src="' + pics[+i] + '" alt="" loading="lazy" style="display:block;max-width:100%;max-height:220px;border-radius:10px;margin:6px 0;object-fit:contain;background:#fff">';
    });
    return h.replace(/\n/g, "<br>");
  }

  function start(cfg) {
    var color = cfg.color || "#0B5D4B";
    var host = document.createElement("div");
    host.id = "gp-site-bot";
    host.style.cssText = "position:fixed;z-index:2147483000;right:0;bottom:0;width:0;height:0";
    document.body.appendChild(host);
    var root = host.attachShadow ? host.attachShadow({ mode: "open" }) : host;
    root.innerHTML =
      "<style>" +
      ":host{all:initial}*{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Noto Sans',sans-serif}" +
      ".fab{position:fixed;right:18px;bottom:18px;width:60px;height:60px;border-radius:50%;border:0;cursor:pointer;background:" + color + ";color:#fff;display:grid;place-items:center;box-shadow:0 10px 28px -8px rgba(0,0,0,.45);transition:transform .2s}" +
      ".fab:hover{transform:scale(1.06)}.fab svg{width:28px;height:28px}" +
      ".fab:before{content:'';position:absolute;inset:0;border-radius:50%;background:" + color + ";animation:ring 2.4s ease-out infinite;z-index:-1}" +
      "@keyframes ring{0%{transform:scale(1);opacity:.5}100%{transform:scale(1.55);opacity:0}}" +
      ".dot{position:absolute;top:3px;right:3px;width:13px;height:13px;border-radius:50%;background:#22c55e;border:2px solid #fff}" +
      ".tip{position:fixed;right:88px;bottom:30px;max-width:230px;background:#fff;color:#111;padding:10px 14px;border-radius:14px 14px 4px 14px;font-size:13.5px;line-height:1.35;box-shadow:0 8px 24px -8px rgba(0,0,0,.3);cursor:pointer;animation:up .35s ease-out}" +
      ".tip b{display:block;margin-bottom:2px}.x{position:absolute;top:-8px;left:-8px;width:20px;height:20px;border-radius:50%;border:0;background:#111;color:#fff;font-size:12px;cursor:pointer;line-height:20px}" +
      ".panel{position:fixed;right:18px;bottom:90px;width:380px;max-width:calc(100vw - 24px);height:min(620px,calc(100vh - 120px));background:#fff;border-radius:20px;overflow:hidden;display:flex;flex-direction:column;box-shadow:0 24px 60px -12px rgba(0,0,0,.4),0 0 0 1px rgba(0,0,0,.06);animation:up .25s ease-out}" +
      "@keyframes up{from{transform:translateY(16px);opacity:0}to{transform:none;opacity:1}}" +
      ".hd{background:" + color + ";color:#fff;padding:14px 16px;display:flex;align-items:center;gap:10px}" +
      ".av{width:38px;height:38px;border-radius:12px;background:rgba(255,255,255,.18);display:grid;place-items:center;overflow:hidden;flex:none}.av img{width:100%;height:100%;object-fit:contain;background:#fff}" +
      ".hd .t{flex:1;min-width:0}.hd .n{font-weight:700;font-size:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.hd .s{font-size:12px;opacity:.85}.hd .s:before{content:'';display:inline-block;width:7px;height:7px;border-radius:50%;background:#4ade80;margin-right:5px}" +
      ".cl{background:rgba(255,255,255,.15);border:0;color:#fff;width:32px;height:32px;border-radius:10px;cursor:pointer;font-size:18px}" +
      ".body{flex:1;overflow-y:auto;padding:14px;background:#f6f7f9;display:flex;flex-direction:column;gap:8px}" +
      ".m{max-width:85%;padding:9px 12px;border-radius:16px;font-size:14px;line-height:1.45;word-wrap:break-word}" +
      ".m.b{background:#fff;color:#111;border-bottom-left-radius:4px;align-self:flex-start;box-shadow:0 1px 2px rgba(0,0,0,.06)}" +
      ".m.u{background:" + color + ";color:#fff;border-bottom-right-radius:4px;align-self:flex-end}" +
      ".m a{color:" + color + ";font-weight:600;text-decoration:none}.m.u a{color:#fff}" +
      ".ok{align-self:center;background:#ecfdf3;color:#067647;font-size:12.5px;font-weight:600;padding:6px 12px;border-radius:999px}" +
      ".typing{display:flex;gap:4px;padding:12px}.typing i{width:7px;height:7px;border-radius:50%;background:#9ca3af;animation:bl 1.2s infinite}.typing i:nth-child(2){animation-delay:.2s}.typing i:nth-child(3){animation-delay:.4s}" +
      "@keyframes bl{0%,80%,100%{opacity:.3;transform:translateY(0)}40%{opacity:1;transform:translateY(-3px)}}" +
      ".chips{display:flex;flex-wrap:wrap;gap:6px;padding:0 14px 10px;background:#f6f7f9}.chip{border:1px solid " + color + "55;background:#fff;color:" + color + ";border-radius:999px;padding:6px 11px;font-size:12.5px;cursor:pointer}" +
      ".ft{display:flex;gap:8px;padding:10px;border-top:1px solid #eee;background:#fff}" +
      ".in{flex:1;border:1px solid #e5e7eb;border-radius:12px;padding:10px 12px;font-size:16px;outline:none;resize:none;max-height:96px;line-height:1.35}.in:focus{border-color:" + color + "}" +
      ".go{width:44px;border:0;border-radius:12px;background:" + color + ";color:#fff;cursor:pointer;display:grid;place-items:center}.go:disabled{opacity:.5}.go svg{width:20px;height:20px}" +
      ".pw{text-align:center;font-size:10.5px;color:#9ca3af;padding:0 0 8px;background:#fff}" +
      "@media(max-width:520px){.panel{right:0;bottom:0;width:100vw;max-width:100vw;height:100%;border-radius:0}.tip{right:84px}}" +
      "@media(prefers-reduced-motion:reduce){.fab:before,.panel,.tip{animation:none}}" +
      "</style>" +
      '<button class="fab" aria-label="Chat with us"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8.5 8.5 0 0 1-12.4 7.6L3 21l1.4-5.4A8.5 8.5 0 1 1 21 12z"/><path d="M8 11h.01M12 11h.01M16 11h.01"/></svg><span class="dot"></span></button>';
    var fab = root.querySelector(".fab");
    var panel = null, body = null, input = null, go = null, chipsEl = null, busy = false, tip = null;

    function persist() { state.at = Date.now(); state.msgs = state.msgs.slice(-40); save(KEY, state); }
    function add(role, text, keep) {
      if (keep !== false) { state.msgs.push({ r: role, t: text }); persist(); }
      if (!body) return;
      var d = document.createElement("div");
      if (role === "ok") { d.className = "ok"; d.textContent = text; }
      else { d.className = "m " + (role === "u" ? "u" : "b"); d.innerHTML = fmt(text); }
      body.appendChild(d);
      body.scrollTop = body.scrollHeight;
    }
    function typing(on) {
      var t = body && body.querySelector(".typing");
      if (on && !t && body) { t = document.createElement("div"); t.className = "m b typing"; t.innerHTML = "<i></i><i></i><i></i>"; body.appendChild(t); body.scrollTop = body.scrollHeight; }
      if (!on && t) t.remove();
    }
    function send(text) {
      text = (text || "").trim();
      if (!text || busy) return;
      busy = true; go.disabled = true;
      if (chipsEl) { chipsEl.remove(); chipsEl = null; }
      add("u", text);
      typing(true);
      fetch(API, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ store: STORE, chat: state.chat, text: text, page: location.href }) })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          typing(false);
          if (j.id) { state.chat = j.id; persist(); }
          if (j.reply) add("b", j.reply);
          if (j.order) add("ok", "✓ Order " + j.order + " placed");
        })
        .catch(function () { typing(false); add("b", "Network issue. Please try again.", false); })
        .then(function () { busy = false; go.disabled = false; input && input.focus(); });
    }
    function open() {
      if (tip) { tip.remove(); tip = null; }
      if (panel) { panel.remove(); panel = null; body = null; return; }
      panel = document.createElement("div");
      panel.className = "panel";
      panel.setAttribute("role", "dialog");
      panel.innerHTML =
        '<div class="hd"><div class="av">' + (cfg.logo ? '<img alt="" src="' + esc(cfg.logo) + '">' : "💬") + '</div><div class="t"><div class="n">' + esc(cfg.name) + '</div><div class="s">Online · replies instantly</div></div><button class="cl" aria-label="Close">✕</button></div>' +
        '<div class="body"></div><div class="ft"><textarea class="in" rows="1" placeholder="Type your question…"></textarea><button class="go" aria-label="Send"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2 11 13M22 2l-7 20-4-9-9-4 20-7z"/></svg></button></div><div class="pw">Powered by Growpefy</div>';
      root.appendChild(panel);
      body = panel.querySelector(".body"); input = panel.querySelector(".in"); go = panel.querySelector(".go");
      panel.querySelector(".cl").onclick = open;
      add("b", cfg.greeting, false);
      state.msgs.forEach(function (m) { add(m.r, m.t, false); });
      if (!state.msgs.length && cfg.chips && cfg.chips.length) {
        chipsEl = document.createElement("div"); chipsEl.className = "chips";
        cfg.chips.forEach(function (c) { var b = document.createElement("button"); b.className = "chip"; b.textContent = c; b.onclick = function () { send(c); }; chipsEl.appendChild(b); });
        panel.insertBefore(chipsEl, panel.querySelector(".ft"));
      }
      go.onclick = function () { var v = input.value; input.value = ""; send(v); };
      input.onkeydown = function (e) { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); go.onclick(); } };
      input.oninput = function () { input.style.height = "auto"; input.style.height = Math.min(96, input.scrollHeight) + "px"; };
      if (window.innerWidth > 520) input.focus();
      state.seen = true; persist();
    }
    fab.onclick = open;
    // A small "Need help?" note once per visit, after a few seconds
    if (!state.seen && !sessionStorage.getItem(KEY + ":tip")) {
      setTimeout(function () {
        if (panel) return;
        try { sessionStorage.setItem(KEY + ":tip", "1"); } catch (e) {}
        tip = document.createElement("div"); tip.className = "tip";
        tip.innerHTML = '<button class="x" aria-label="Close">✕</button><b>Koi sawal hai? 👋</b>Price, delivery, warranty — poochhiye, ya yahin order kijiye.';
        tip.onclick = function (e) { if (e.target.className === "x") { tip.remove(); tip = null; return; } open(); };
        root.appendChild(tip);
      }, 7000);
    }
  }
})();
