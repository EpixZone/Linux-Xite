"use strict";

(() => {
  const el = id => document.getElementById(id);
  const main = document.querySelector("main");
  const minimumVersion = "0.7.3";
  let command, session, terminal, awaitingApproval = false;
  let upgradeRequired = false;
  let reconnectPending = false;
  const mib = 1024 * 1024;
  const settings = el("resource-settings");
  const fields = [...settings.querySelectorAll("input")];
  let localData = {};
  let resources = null;
  let preferredMemory;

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

  function showCompatibility(server) {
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
    hint.textContent = notice +
      "EpixNet asks for approval when Linux needs new EVX permissions.";
  }

  function message(text = "") {
    el("message").textContent = text;
    el("message").hidden = !text;
  }

  // Preferences live in the wrapper's storage for this Xite and identity.
  // They never authorize a grant. The wrapper compares every boot to EVX.
  function restoreSettings(data) {
    localData = data && typeof data === "object" && !Array.isArray(data) ? data : {};
    const saved = localData.linuxSettings;
    const limits = saved?.resources;
    resources = limits && fields.every(field => {
      const value = limits[field.id];
      const min = field.id === "memory-mib" ? limits["ram-mib"] + 1 : Number(field.min);
      return Number.isInteger(value) && value >= min && value <= Number(field.max);
    }) ? limits : null;
    el("runtime").value = saved?.runtime === "infinite" ? "infinite" : "timed";
    el("storage").value = saved?.storage === "persistent" ? "persistent" : "temporary";
    updateSessionDescription();
  }

  async function savePreferences() {
    updateSessionDescription();
    localData.linuxSettings = { runtime: el("runtime").value, storage: el("storage").value, resources };
    try {
      await command("wrapperSetLocalStorage", localData);
    } catch {
      message("Couldn’t save settings on this device. Your changes apply until you reload.");
    }
  }

  function updateSessionDescription(info) {
    const infinite = el("runtime").value === "infinite";
    const persistent = el("storage").value === "persistent";
    const seconds = info?.resource_limits?.wall_seconds ?? resources?.["wall-seconds"] ?? 300;
    const duration = seconds % 60 ? seconds + " seconds" : seconds / 60 + (seconds === 60 ? " minute" : " minutes");
    const ram = info?.guest_ram_bytes ? info.guest_ram_bytes / mib : resources?.["ram-mib"] ?? 32;
    el("ram-label").textContent = ram + " MiB RAM";
    el("timed-label").textContent = duration;
    el("runtime-description").textContent = infinite ? "Boot a BusyBox shell without a time limit. EVX resource limits still apply."
      : `Boot a BusyBox shell for up to ${duration}.`;
    el("storage-description").textContent = persistent ? "Files in /root stay for the next persistent session. Other files are temporary."
      : "Files disappear when the session ends.";
  }

  function updateModes() {
    const infinite = el("settings-runtime").value === "infinite";
    const persistent = el("settings-storage").value === "persistent";
    for (const [field, disabled] of [[el("wall-seconds"), infinite], [el("storage-mib"), !persistent]]) {
      if (disabled && !field.validity.valid) field.value = resources?.[field.id] ?? field.defaultValue;
      field.disabled = disabled;
    }
    el("no-deadline").hidden = !infinite;
    el("no-storage").hidden = persistent;
    el("time-hint").textContent = infinite ? "Other limits still apply" : "60 to 600 seconds";
    el("quota-hint").textContent = persistent ? "1 to 4 MiB for /root" : "Files are temporary";
  }

  function updateMemory() {
    const ram = el("ram-mib");
    if (!ram.validity.valid) return;
    const memory = el("memory-mib");
    memory.min = ram.valueAsNumber + 1;
    memory.value = Math.max(preferredMemory, Number(memory.min));
    el("ram-hint").textContent = preferredMemory < Number(memory.min)
      ? `Wasm memory raised to ${memory.min} MiB` : "32 to 128 MiB";
    el("memory-hint").textContent = `${memory.min} to 192 MiB, including Linux RAM`;
  }

  function populateSettings(defaults) {
    for (const field of fields) {
      field.value = defaults ? field.defaultValue : resources?.[field.id] ?? field.defaultValue;
    }
    el("settings-runtime").value = defaults ? "timed" : el("runtime").value;
    el("settings-storage").value = defaults ? "temporary" : el("storage").value;
    preferredMemory = el("memory-mib").valueAsNumber;
    updateModes();
    updateMemory();
  }

  function saveSettings() {
    for (const field of fields) {
      if (!field.checkValidity()) {
        if (field.closest("details")) el("advanced-settings").open = true;
        field.reportValidity();
        return;
      }
    }
    resources = Object.fromEntries(fields.map(field => [field.id, field.valueAsNumber]));
    el("runtime").value = el("settings-runtime").value;
    el("storage").value = el("settings-storage").value;
    settings.close();
    message();
    void savePreferences();
  }

  function resourceLimits(persistent) {
    return {
      memory_bytes: resources["memory-mib"] * mib,
      fuel: resources["fuel-billions"] * 1e9,
      host_calls: resources["host-calls"],
      storage_bytes: persistent ? resources["storage-mib"] * mib : 0,
      wall_seconds: resources["wall-seconds"],
      host_call_seconds: resources["call-seconds"],
      process_cpu_seconds: resources["cpu-seconds"],
      process_rss_bytes: resources["rss-mib"] * mib
    };
  }

  function controls() {
    const busy = Boolean(awaitingApproval || session || !command || upgradeRequired);
    el("boot").disabled = el("restart").disabled = busy;
    el("runtime").disabled = el("storage").disabled = el("settings").disabled = busy || reconnectPending;
    el("settings").title = session ? "Stop Linux to change resource settings" : "Resource settings";
    if (settings.open && el("settings").disabled) settings.close();
    let action = reconnectPending ? "Reconnect" : "";
    if (awaitingApproval) action = reconnectPending ? "Reconnecting…" : "Starting…";
    el("boot-label").textContent = action || "Boot Linux";
    el("restart").textContent = action || "Boot again";
    el("copy").disabled = !command;
    el("stop").hidden = !session;
    el("keys").hidden = !session || !terminal;
    el("remaining").hidden = !session || session.unlimited;
    el("stop").disabled = Boolean(session?.stopping);
    el("welcome").hidden = Boolean(session || terminal);
    const starting = Boolean(session && !terminal);
    el("booting").hidden = !starting;
    main.classList.toggle("starting", starting);
    if (starting) {
      el("boot-title").textContent = session.stopping ? "Stopping Linux…" : "Booting Linux…";
      if (session.stopping) el("boot-note").hidden = true;
    }
    el("terminal").hidden = !terminal;
    el("restart").hidden = !terminal || Boolean(session);
    main.classList.toggle("live", Boolean(session));
    if (session) {
      const status = starting ? "Booting" : "Running";
      el("status").textContent = session.stopping ? "Stopping" : status;
    } else {
      let status = reconnectPending ? "Ready to reconnect" : "Stopped";
      if (awaitingApproval) status = "Review in EpixNet";
      if (upgradeRequired) status = "Update required";
      if (!command) status = "Offline";
      el("status").textContent = status;
    }
  }

  function openTerminal() {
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
    restoreSettings(localData);
    controls();
    if (reason === "Guest exited with status 3.") {
      message("Linux couldn’t save the latest changes in /root. Check the storage quota. Your previous save is intact.");
    } else if (/observed process CPU limit/i.test(reason)) {
      message("Linux reached its CPU limit. Increase CPU time in Resource settings for a longer session.");
    } else if (/observed process RSS limit/i.test(reason)) {
      message("Linux reached its worker memory limit. Increase Worker memory under Advanced EVX limits.");
    } else if (/host call budget|worker IPC call budget/i.test(reason)) {
      message("Linux used all its host calls. Review Host calls under Advanced EVX limits.");
    } else if (/fuel exhausted|out of fuel/i.test(reason)) {
      message("Linux ran out of instruction fuel. Review Instruction fuel under Advanced EVX limits.");
    } else {
      message(reason);
    }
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
        if (reply.output) showOutput(reply.output);
        if (reply.done) {
          finish(reply.message || "Session ended.");
          return;
        }
      }
    } catch (error) {
      if (session === current && !current.stopping) {
        finish(error.message);
      }
    }
  }

  // The quiet guest can spend a long time loading before writing to ttyS0.
  // Wait for real console text so an empty cursor never looks like a prompt.
  function showOutput(output) {
    if (!terminal) {
      if (!output.trim()) return;
      openTerminal();
      if (session.unlimited) clearInterval(session.clock);
    }
    terminal.write(output);
  }

  function handleResume(info) {
    reconnectPending = info?.running === true;
    if (info?.terminal) {
      attach(info);
      return true;
    }
    controls();
    return reconnectPending;
  }

  function clockText(seconds) {
    return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
  }

  function attach(info) {
    reconnectPending = false;
    terminal?.dispose();
    terminal = null;
    const unlimited = info.unlimited_runtime === true;
    session = { id: info.terminal, input: "", stopping: false, unlimited };
    el("runtime").value = unlimited ? "infinite" : "timed";
    el("storage").value = info.persistent_storage === true ? "persistent" : "temporary";
    updateSessionDescription(info);
    const start = performance.now();
    const tick = () => {
      const elapsed = (performance.now() - start) / 1000;
      if (!terminal) {
        el("elapsed").textContent = clockText(Math.floor(elapsed));
        el("boot-note").hidden = elapsed < 60 || session.stopping;
      }
      if (!unlimited) {
        const left = Math.max(0, Math.ceil(info.wall_seconds - elapsed));
        el("remaining").textContent = clockText(left);
        el("remaining").classList.toggle("ending", left < 30);
      }
    };
    tick();
    session.clock = setInterval(tick, 1000);
    if (info.output) showOutput(info.output);
    controls();
    void poll(session);
  }

  async function boot() {
    if (!command || session || awaitingApproval || upgradeRequired) return;
    awaitingApproval = true;
    message();
    controls();
    try {
      if (reconnectPending) {
        if (!handleResume(await command("evxResumeTerminal", { recover: true }))) {
          message("The previous Linux session ended.");
        }
        return;
      }
      const options = {
        unlimited_runtime: el("runtime").value === "infinite",
        persistent_storage: el("storage").value === "persistent"
      };
      const request = {
        program: options.persistent_storage ? "linux-persistent" : "linux",
        boot_intent: true
      };
      if (resources || options.unlimited_runtime || options.persistent_storage) {
        const inspection = await command("evxInspect");
        if (inspection?.host?.terminal_options !== true) {
          return message("Update EpixNet to use the selected session options.");
        }
        if (resources && inspection.host.terminal_resources === true) {
          options.guest_ram_bytes = resources["ram-mib"] * mib;
          options.resource_limits = resourceLimits(options.persistent_storage);
        } else if (resources && fields.some(field => resources[field.id] !== Number(field.defaultValue))) {
          return message("Update EpixNet to use custom resource settings or choose Use defaults.");
        }
        if (options.resource_limits || options.unlimited_runtime || options.persistent_storage) {
          request.terminal_options = options;
        }
      }
      const grant = await command("evxRequest", request);
      if (!grant?.granted) return message("Boot cancelled. No terminal was started.");
      if (typeof grant.terminal !== "string" || !grant.terminal) {
        return message("This node did not start a terminal. Check EVX support in EpixNet.");
      }
      if (options.unlimited_runtime !== (grant.unlimited_runtime === true) ||
          options.persistent_storage !== (grant.persistent_storage === true) ||
          (options.resource_limits && (options.guest_ram_bytes !== grant.guest_ram_bytes ||
            Object.entries(options.resource_limits).some(([key, value]) => grant.resource_limits?.[key] !== value)))) {
        await command("evxTerminal", { terminal: grant.terminal, input: "", stop: true });
        return message("EpixNet did not start Linux with the selected settings.");
      }
      attach(grant);
    } catch (error) {
      if (session) await stop();
      if (!session && /terminal already running/.test(error.message)) {
        const existing = await command?.("evxResumeTerminal").catch(() => null);
        if (handleResume(existing)) return;
      }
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
    try {
      const reply = await command("evxTerminal", { terminal: current.id, input: "", stop: true });
      if (session === current) finish(reply.message || "Session stopped.");
    } catch (error) {
      if (session === current) finish("Could not confirm shutdown. " + error.message);
    }
  }

  el("runtime").onchange = el("storage").onchange = savePreferences;
  el("settings").onclick = () => {
    populateSettings(false);
    el("advanced-settings").open = false;
    settings.showModal();
    settings.querySelector(".settings-body").scrollTop = 0;
  };
  el("settings-runtime").onchange = el("settings-storage").onchange = updateModes;
  el("ram-mib").oninput = updateMemory;
  el("memory-mib").oninput = event => {
    if (event.target.validity.valid) {
      preferredMemory = event.target.valueAsNumber;
      el("ram-hint").textContent = "32 to 128 MiB";
    }
  };
  el("save-settings").onclick = saveSettings;
  el("reset-settings").onclick = () => populateSettings(true);
  el("close-settings").onclick = el("cancel-settings").onclick = () => settings.close();
  settings.onkeydown = event => {
    if (event.key === "Enter" && event.target.tagName === "INPUT") saveSettings();
  };
  el("boot").onclick = el("restart").onclick = boot;
  el("stop").onclick = stop;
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
    const address = el("copy").dataset.address;
    const output = el("copied");
    if (!address) return;
    clearTimeout(copiedTimer);
    try {
      await navigator.clipboard.writeText(address);
      output.textContent = "Copied";
      copiedTimer = setTimeout(() => { output.textContent = ""; }, 2200);
    } catch {
      output.textContent = address;
      getSelection()?.selectAllChildren(output);
    }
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
      const [site, server, preferences] = await Promise.all([
        cmd("siteInfo"),
        cmd("serverInfo").catch(() => null),
        cmd("wrapperGetLocalStorage").catch(() => null)
      ]);
      const address = site.content?.address || site.address;
      if (!isXiteAddress(address)) throw new Error("Missing or invalid EpixNet Xite address.");
      el("copy").dataset.address = address;
      restoreSettings(preferences);
      showCompatibility(server);
      const existing = upgradeRequired ? null : await cmd("evxResumeTerminal").catch(() => null);
      command = cmd;
      controls();
      message();
      handleResume(existing);
    } catch (error) {
      disconnected(error.message);
    }
  }, disconnected);
})();
