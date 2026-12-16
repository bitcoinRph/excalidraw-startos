// Self-hosted live-collaboration relay: the protocol of excalidraw-room
// (https://github.com/excalidraw/excalidraw-room), which the app speaks to
// through socket.io. The relay forwards end-to-end encrypted messages
// between the members of a room and never sees their content.
import { Server } from "socket.io";

import type { Server as HttpServer } from "node:http";

const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const ROOM_RE = /^[A-Za-z0-9_-]{8,64}$/;

export const attachCollab = (httpServer: HttpServer) => {
  const io = new Server(httpServer, {
    path: "/socket.io/",
    transports: ["websocket", "polling"],
    maxHttpBufferSize: MAX_MESSAGE_BYTES,
    // same origin behind nginx; no cross-origin browsers need it
    cors: undefined,
    serveClient: false,
  });

  io.on("connection", (socket) => {
    io.to(socket.id).emit("init-room");

    socket.on("join-room", async (roomID: unknown) => {
      if (typeof roomID !== "string" || !ROOM_RE.test(roomID)) return;
      await socket.join(roomID);
      const sockets = await io.in(roomID).fetchSockets();
      if (sockets.length <= 1) {
        io.to(socket.id).emit("first-in-room");
      } else {
        socket.broadcast.to(roomID).emit("new-user", socket.id);
      }
      io.in(roomID).emit("room-user-change", sockets.map((s) => s.id));
    });

    const inRoom = (roomID: unknown): roomID is string =>
      typeof roomID === "string" && socket.rooms.has(roomID);

    socket.on("server-broadcast", (roomID: unknown, encryptedData: unknown, iv: unknown) => {
      if (!inRoom(roomID)) return;
      socket.broadcast.to(roomID).emit("client-broadcast", encryptedData, iv);
    });

    socket.on("server-volatile-broadcast", (roomID: unknown, encryptedData: unknown, iv: unknown) => {
      if (!inRoom(roomID)) return;
      socket.volatile.broadcast.to(roomID).emit("client-broadcast", encryptedData, iv);
    });

    socket.on("user-follow", async (payload: any) => {
      const target = payload?.userToFollow?.socketId;
      if (typeof target !== "string" || target.length > 64) return;
      const roomID = `follow@${target}`;
      if (payload.action === "FOLLOW") await socket.join(roomID);
      else if (payload.action === "UNFOLLOW") await socket.leave(roomID);
      else return;
      const followedBy = (await io.in(roomID).fetchSockets()).map((s) => s.id);
      io.to(target).emit("user-follow-room-change", followedBy);
    });

    socket.on("disconnecting", async () => {
      for (const roomID of socket.rooms) {
        if (roomID === socket.id) continue;
        const others = (await io.in(roomID).fetchSockets()).filter((s) => s.id !== socket.id);
        const isFollowRoom = roomID.startsWith("follow@");
        if (!isFollowRoom && others.length > 0) {
          socket.broadcast.to(roomID).emit("room-user-change", others.map((s) => s.id));
        }
        if (isFollowRoom && others.length === 0) {
          io.to(roomID.replace("follow@", "")).emit("broadcast-unfollow");
        }
      }
    });
  });

  return {
    io,
    stats: () => ({ connections: io.engine.clientsCount }),
  };
};
