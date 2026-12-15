"use strict";

(() => {
  const el = id => document.getElementById(id);
  const main = document.querySelector("main");
  const addressPattern = /^epix1[023456789acdefghjklmnpqrstuvwxyz]{38}$/;
  const minimumVersion = "0.7.1";
  let command, session, terminal, awaitingApproval = false;
  let upgradeRequired = false;

  function checkVersion(value) {
    const version = typeof value === "string" ? value.trim().replace(/^v/i, "") : "";
    const match = /^(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?(?:\+[\w.-]+)?$/.exec(version);
    if (!match) return null;

    const minimum = minimumVersion.split(".").map(Number);
    const parts = match.slice(1, 4).map(Number);
    const difference = parts.findIndex((part, index) => part !== minimum[index]);
    // A prerelease of the minimum version still predates that release.
    const older = difference < 0 ? Boolean(match[4]) : parts[difference] < minimum[difference];
    return { version, older };
  }

  function showCompatibility(server, owned) {
    const info = checkVersion(server?.version);
    const popup = el("upgrade");
    const hint = el("boot-hint");
    const requirement = `EpixNet v${minimumVersion} or later`;
    if (info?.older) {
      hint.textContent = `Upgrade to ${requirement} to boot Linux.`;
      el("installed-version").textContent = "v" + info.version;
      el("required-version").textContent = "v" + minimumVersion;
      if (!upgradeRequired) popup.showModal();
      upgradeRequired = true;
      return;
    }
    upgradeRequired = false;
    if (popup.open) popup.close();
    const notice = info ? "" : `Couldn’t verify the version. Linux.epix requires ${requirement}. `;
    hint.textContent = notice + (owned ? "Bookmark this clone. " : "") +
      "Boot Linux opens EpixNet’s approval prompt for EVX resources and wildcard network access.";
  }

  function message(text = "") {
    el("message").textContent = text;
    el("message").hidden = !text;
  }

  function controls() {
    const busy = Boolean(awaitingApproval || session || !command || upgradeRequired);
    el("boot").disabled = el("restart").disabled = busy;
    el("copy").disabled = !command;
    el("stop").hidden = el("remaining").hidden = el("keys").hidden = !session;
    el("stop").disabled = Boolean(session?.stopping);
    el("welcome").hidden = Boolean(terminal);
    el("terminal").hidden = !terminal;
    el("restart").hidden = !terminal || Boolean(session);
    main.classList.toggle("live", Boolean(session));
    if (!session) {
      let status = awaitingApproval ? "Review in EpixNet" : "Stopped";
      if (upgradeRequired) status = "Update required";
      if (!command) status = "Offline";
      el("status").textContent = status;
    }
  }

  function openTerminal() {
    terminal?.dispose();
    terminal = new Terminal({
      fontFamily: 'ui-monospace, "SF Mono", Consolas, "Liberation Mono", monospace',
      fontSize: innerWidth < 600 ? 13 : 15,
      lineHeight: 1.2,
      cursorBlink: true,
      scrollback: 3000,
      theme: {
        background: "#0a0e0f", foreground: "#dcebe5", cursor: "#84edb2",
        green: "#84edb2", yellow: "#ffca64", blue: "#84bbef", red: "#ff9886",
        selectionBackground: "#335549"
      },
      linkHandler: { activate() {} }
    });
    const fit = new FitAddon.FitAddon();
    terminal.loadAddon(fit);
    controls();
    terminal.open(el("terminal"));
    terminal.onData(input);
    fit.fit();
    session.resize = new ResizeObserver(() => fit.fit());
    session.resize.observe(el("terminal"));
    terminal.focus();
  }

  function input(data) {
    if (!session || session.stopping) return;
    if (session.input.length + data.length > 8192) {
      message("Input too long. Paste smaller pieces.");
      return;
    }
    session.input += data;
  }

  function finish(reason) {
    clearInterval(session.clock);
    session.resize?.disconnect();
    if (terminal) terminal.options.disableStdin = true;
    session = null;
    controls();
    message(reason);
  }

  async function poll(current) {
    // One request at a time keeps the stream ordered. Up to 256 Unicode
    // code points always fit the 1024-byte UTF-8 input allowance.
    try {
      while (current === session && !current.stopping) {
        const input = Array.from(current.input).slice(0, 256).join("");
        current.input = current.input.slice(input.length);
        const reply = await command("evxTerminal", { terminal: current.id, input, stop: false });
        if (session !== current || current.stopping) return;
        if (reply.output) {
          terminal.write(reply.output);
          el("status").textContent = "Running";
        }
        if (reply.done) {
          finish(reply.message || "Session ended.");
          return;
        }
      }
    } catch (error) {
      if (session === current && !current.stopping) {
        command("evxTerminal", { terminal: current.id, input: "", stop: true }).catch(() => {});
        finish(error.message);
      }
    }
  }

  async function boot() {
    if (!command || session || awaitingApproval || upgradeRequired) return;
    awaitingApproval = true;
    message();
    controls();
    try {
      const grant = await command("evxRequest", { program: "linux" });
      if (!grant?.granted) return message("Boot cancelled. No terminal was started.");
      if (typeof grant.terminal !== "string" || !grant.terminal) {
        return message("This node did not start a terminal. Check EVX support in EpixNet.");
      }
      session = { id: grant.terminal, input: "", stopping: false };
      const end = performance.now() + grant.wall_seconds * 1000;
      const tick = () => {
        const left = Math.max(0, Math.ceil((end - performance.now()) / 1000));
        el("remaining").textContent = Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0");
        el("remaining").classList.toggle("ending", left < 30);
      };
      tick();
      session.clock = setInterval(tick, 1000);
      el("status").textContent = "Booting";
      openTerminal();
      void poll(session);
    } catch (error) {
      if (session) await stop();
      message(error.message);
    } finally {
      awaitingApproval = false;
      controls();
    }
  }

  async function stop() {
    if (!session || session.stopping) return;
    const current = session;
    current.stopping = true;
    controls();
    el("status").textContent = "Stopping";
    try {
      const reply = await command("evxTerminal", { terminal: current.id, input: "", stop: true });
      if (session === current) finish(reply.message || "Session stopped.");
    } catch (error) {
      if (session === current) finish("Could not confirm shutdown. " + error.message);
    }
  }

  el("boot").onclick = el("restart").onclick = boot;
  el("stop").onclick = stop;
  addEventListener("pagehide", stop);
  el("terminal").onclick = () => terminal.focus();
  el("keys").onclick = event => {
    const key = event.target.dataset.key;
    const shortcuts = { cancel: "\x03", escape: "\x1b", tab: "\t", up: "\x1b[A", down: "\x1b[B", left: "\x1b[D", right: "\x1b[C" };
    if (key) {
      input(shortcuts[key]);
      terminal.focus();
    }
  };
  el("expand").onclick = () => {
    const expanded = main.classList.toggle("expanded");
    const button = el("expand");
    button.setAttribute("aria-pressed", expanded);
    button.title = expanded ? "Restore terminal" : "Expand terminal";
    button.setAttribute("aria-label", button.title);
    terminal?.focus();
  };
  el("guide").onclick = () => el("network-guide").showModal();
  el("close-guide").onclick = () => el("network-guide").close();
  el("close-upgrade").onclick = () => el("upgrade").close();
  let copiedTimer;
  el("copy").onclick = async () => {
    const address = el("address");
    let copied = false;
    try {
      await navigator.clipboard.writeText(address.textContent);
      copied = true;
    } catch {
      // The wrapper may not delegate clipboard-write to an isolated frame.
      const selection = getSelection();
      selection.selectAllChildren(address);
    }
    el("copied").textContent = copied ? "Copied" : "Selected for copying";
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => { el("copied").textContent = ""; }, 2200);
  };

  function disconnected(reason) {
    command = null;
    el("boot-hint").textContent = "Connect to EpixNet to boot Linux.";
    if (session) finish(reason);
    else {
      controls();
      message(reason);
    }
  }

  connectXite(async cmd => {
    try {
      const [site, server] = await Promise.all([
        cmd("siteInfo"),
        cmd("serverInfo").catch(() => null)
      ]);
      const address = site.content?.address || site.address;
      if (!addressPattern.test(address)) throw new Error("Missing EpixNet Xite address.");
      el("address").textContent = address;
      const owned = site.settings?.own === true && site.privatekey === true;
      el("label").textContent = owned ? "Your clone address" : "Xite address";
      el("headline").textContent = owned ? "Your Linux clone is ready" : "Linux in EVX";
      showCompatibility(server, owned);
      command = cmd;
      controls();
      message();
    } catch (error) {
      disconnected(error.message);
    }
  }, disconnected);
})();
