import { DurableObject } from "cloudflare:workers";

// Static files come from www/; this script only sees /ws and /api/ice-servers.
export default {
  fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/ws") return env.ROOM.get(env.ROOM.idFromName("lobby")).fetch(request);
    // STUN lets peers find a direct path; when there isn't one, audio goes through the Room instead.
    if (pathname === "/api/ice-servers") return Response.json({ iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }] });
    return new Response("Not found", { status: 404 });
  },
};

// Relayed audio is capped per day, well inside the Workers free plan, so signaling keeps working.
const RELAYED_PACKETS_PER_DAY = 1_000_000;

// Everyone connected, as hibernatable WebSockets: the room sleeps between messages.
// Text messages are signaling: each goes to the user in its `to_id`, stamped with the sender's
// `from_id`. Binary messages are audio for peers that can't connect directly: a 4-byte user id,
// then the packet; the id is swapped from recipient to sender on the way through.
export class Room extends DurableObject {
  day = "";
  relayed = 0;

  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });

    const id = (await this.ctx.storage.get("nextId")) ?? 1;
    await this.ctx.storage.put("nextId", id + 1);

    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(id);
    server.send(JSON.stringify({ type: "Welcome", user_id: id }));
    this.broadcastUsers();
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(socket, data) {
    if (typeof data !== "string") return this.relay(socket, data);

    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (message?.constructor !== Object || !Number.isInteger(message.to_id)) return;

    message.from_id = socket.deserializeAttachment();
    this.user(message.to_id)?.send(JSON.stringify(message));
  }

  relay(socket, data) {
    const today = new Date().toISOString().slice(0, 10);
    if (this.day !== today) [this.day, this.relayed] = [today, 0];
    if (data.byteLength < 5 || ++this.relayed > RELAYED_PACKETS_PER_DAY) return;

    const header = new DataView(data, 0, 4);
    const peer = this.user(header.getUint32(0));
    header.setUint32(0, socket.deserializeAttachment());
    peer?.send(data);
  }

  user(id) {
    return this.ctx.getWebSockets().find((s) => s.deserializeAttachment() === id);
  }

  webSocketClose(socket) {
    socket.close();
    this.broadcastUsers(socket);
  }

  webSocketError(socket) {
    this.broadcastUsers(socket);
  }

  broadcastUsers(leaving) {
    const sockets = this.ctx.getWebSockets().filter((s) => s !== leaving);
    const list = JSON.stringify({ type: "UserList", users: sockets.map((s) => s.deserializeAttachment()) });
    for (const socket of sockets) socket.send(list);
  }
}
