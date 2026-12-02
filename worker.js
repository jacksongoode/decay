import { DurableObject } from "cloudflare:workers";

// Static files come from www/; this script only sees /ws and /api/ice-servers.
export default {
  fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/ws") return env.ROOM.get(env.ROOM.idFromName("lobby")).fetch(request);
    if (pathname === "/api/ice-servers") return Response.json({ iceServers: iceServers(env) });
    return new Response("Not found", { status: 404 });
  },
};

function iceServers(env) {
  const servers = [{ urls: "stun:stun.l.google.com:19302" }];
  if (env.TURN_USERNAME && env.TURN_CREDENTIAL) {
    servers.push({
      urls: ["turn:global.relay.metered.ca:80", "turn:global.relay.metered.ca:443"],
      username: env.TURN_USERNAME,
      credential: env.TURN_CREDENTIAL,
    });
  }
  return servers;
}

// Everyone connected, as hibernatable WebSockets: the room sleeps between messages.
// Each message goes to the user in its `to_id`, stamped with the sender's `from_id`.
export class Room extends DurableObject {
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

  webSocketMessage(socket, text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (message?.constructor !== Object || !Number.isInteger(message.to_id)) return;

    message.from_id = socket.deserializeAttachment();
    const peer = this.ctx.getWebSockets().find((s) => s.deserializeAttachment() === message.to_id);
    peer?.send(JSON.stringify(message));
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
