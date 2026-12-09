
import express from "express";
import http from "http";
import WebSocket, { WebSocketServer } from "ws";

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

const PORT = process.env.PORT || 10000;
const API_KEY = process.env.FP_API_KEY;
const SYMBOL = process.env.MFP_SYMBOL;
const PROVIDER = process.env.MFP_PROVIDER;

let upstream;
let feedStatus = "waiting_for_configuration";
let lastMessage = null;
let reconnectDelay = 2000;

app.get("/", (_req, res) => {
  res.json({
    service: "JM CAPITAL AI",
    status: feedStatus,
    symbol: SYMBOL || null,
    provider: PROVIDER || null,
    lastMessage
  });
});

app.get("/health", (_req, res) => {
  res.json({
    status: feedStatus,
    connected: upstream?.readyState === WebSocket.OPEN
  });
});

wss.on("connection", (client) => {
  client.send(JSON.stringify({
    type: "status",
    status: feedStatus
  }));
});

server.on("upgrade", (req, socket, head) => {
  if (req.url !== "/stream") {
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (client) => {
    wss.emit("connection", client, req);
  });
});

function broadcast(data) {
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(data);
    }
  }
}

function connectMarketFeed() {
  if (!API_KEY || !SYMBOL || !PROVIDER) {
    feedStatus = "waiting_for_configuration";
    return;
  }

  feedStatus = "connecting";

  upstream = new WebSocket(
    "wss://api-stream.myfundedperpetuals.com/v1/market-data",
    {
      headers: {
        Authorization: `Bearer ${API_KEY}`
      }
    }
  );

  upstream.on("open", () => {
    feedStatus = "connected";
    reconnectDelay = 2000;

    const subscriptions = [
      {
        op: "sub",
        id: 1,
        channel: "ticks",
        payload: {
          symbols: [SYMBOL],
          providers: [PROVIDER]
        }
      },
      {
        op: "sub",
        id: 2,
        channel: "candles",
        payload: {
          symbols: [SYMBOL],
          providers: [PROVIDER],
          intervals: ["1m", "5m", "15m", "1h"],
          historyLimit: 100
        }
      }
    ];

    for (const subscription of subscriptions) {
      upstream.send(JSON.stringify(subscription));
    }

    broadcast(JSON.stringify({
      type: "status",
      status: "connected"
    }));
  });

  upstream.on("message", (data) => {
    const message = data.toString();
    lastMessage = new Date().toISOString();
    broadcast(message);
  });

  upstream.on("error", () => {
    feedStatus = "connection_error";
  });

  upstream.on("close", () => {
    feedStatus = "disconnected";

    broadcast(JSON.stringify({
      type: "status",
      status: "disconnected"
    }));

    setTimeout(connectMarketFeed, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 30000);
  });
}

server.listen(PORT, () => {
  console.log(`JM CAPITAL AI backend running on ${PORT}`);
  connectMarketFeed();
});
