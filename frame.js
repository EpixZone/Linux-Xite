"use strict";

// The wrapper owns the socket, consent prompt and address binding.
function connectXite(open, close) {
  const nonce = new URLSearchParams(location.search).get("wrapper_nonce");
  if (!nonce || parent === window) {
    close("Open this Xite through your EpixNet node.");
    return;
  }

  // Isolated Xite files can be served on an epix-ADDRESS.localhost
  // subdomain. The wrapper stays on the original loopback host and port.
  const origins = new Set([location.origin]);
  if (/^epix-epix1[a-z0-9]{38}\.localhost$/.test(location.hostname)) {
    for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
      const wrapper = new URL(location.href);
      wrapper.hostname = host;
      origins.add(wrapper.origin);
    }
  }
  const ancestor = location.ancestorOrigins?.[0];
  let target = origins.has(ancestor) ? ancestor : null;
  const pending = new Map();
  let sequence = 0;
  let online = false;
  function send(message) {
    if (sequence >= 999999) throw new Error("Reload the Xite to continue.");
    const id = ++sequence;
    const payload = { ...message, id, wrapper_nonce: nonce };
    // Without ancestorOrigins only the initial handshake needs to try
    // multiple origins. The first reply pins all subsequent exchanges.
    if (target) parent.postMessage(payload, target);
    else for (const origin of origins) parent.postMessage(payload, origin);
    return id;
  }

  function command(cmd, params = {}) {
    return new Promise((resolve, reject) => {
      if (!online) throw new Error("Disconnected from EpixNet.");
      const id = send({ cmd, params });
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("EpixNet did not respond. Reload the Xite before retrying."));
      }, cmd === "evxTerminal" ? 15000 : 300000);
      pending.set(id, result => {
        clearTimeout(timer);
        if (result?.error) reject(new Error(result.error));
        else resolve(result);
      });
    });
  }

  addEventListener("message", ({ source, origin, data }) => {
    if (source !== parent || !data || !origins.has(origin)) return;
    if (target && origin !== target) return;
    target = origin;
    switch (data.cmd) {
      case "response":
        pending.get(data.to)?.(data.result);
        pending.delete(data.to);
        break;
      case "ping":
        send({ cmd: "response", to: data.id, result: "pong" });
        break;
      case "wrapperReady":
        send({ cmd: "innerReady" });
        break;
      case "wrapperOpenedWebsocket":
        if (!online) {
          online = true;
          open(command);
        }
        break;
      case "wrapperClosedWebsocket":
        online = false;
        // Never replay terminal input or a boot request across connections.
        for (const reply of pending.values()) reply({ error: "Connection to EpixNet lost." });
        pending.clear();
        close("Disconnected from EpixNet. Waiting for the node…");
        break;
    }
  });
  send({ cmd: "innerReady" });
  send({ cmd: "wrapperSetViewport", params: "width=device-width, initial-scale=1" });
}
