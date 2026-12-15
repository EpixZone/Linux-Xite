"use strict";

// The wrapper owns the socket, consent prompt and address binding.
function connectXite(open, close) {
  const nonce = new URLSearchParams(location.search).get("wrapper_nonce");
  if (!nonce || parent === window) {
    close("Open this Xite through your EpixNet node.");
    return;
  }

  const pending = new Map();
  let sequence = 0;
  let online = false;
  function send(message) {
    if (sequence >= 999999) throw new Error("Reload the Xite to continue.");
    const id = ++sequence;
    parent.postMessage({ ...message, id, wrapper_nonce: nonce }, "*");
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

  addEventListener("message", ({ source, data }) => {
    if (source !== parent || !data) return;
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
