require("dotenv").config();
require("./bot"); // Inicia o bot do Discord junto com a API.
const express = require("express");
const crypto = require("crypto");
const Console = require("./ConsoleUtils");
const CryptoUtils = require("./CryptoUtils");
const bodyParser = require('body-parser');
const AntiCheat = require('./AntiCheatUtils');
const { handlePartyUpdate } = require("./LazyRoomUtils");

const {
  BackendUtils,
  UserModel,
  UserController,
  RoundController,
  BattlePassController,
  EconomyController,
  AnalyticsController,
  FriendsController,
  NewsController,
  MissionsController,
  TournamentXController,
  MatchmakingController,
  TournamentController,
  SocialController,
  EventsController,
  CheatController,
  CreatorCodeController,
  authenticate,
  errorControll,
  sendShared,
  OnlineCheck,
  VerifyPhoton,
  getAppId,
  sendADM,
  Database
} = require("./BackendUtils");

const app = express();
// Corrige URLs que chegam com barras iniciais duplicadas, como //user/login.
app.use((req, res, next) => {
  if (typeof req.url === "string") {
    const queryIndex = req.url.indexOf("?");
    const pathname = queryIndex >= 0 ? req.url.slice(0, queryIndex) : req.url;
    const query = queryIndex >= 0 ? req.url.slice(queryIndex) : "";
    req.url = pathname.replace(/^\/{2,}/, "/") + query;
  }
  next();
});
app.set("trust proxy", true); // IP real do jogador atras do proxy da hospedagem

// Evita que um erro async em qualquer rota deixe a requisição pendurada (loading infinito)
for (const method of ["get", "post", "put", "delete"]) {
  const original = app[method].bind(app);
  app[method] = (path, ...handlers) => {
    if (method === "get" && handlers.length === 0) return original(path); // app.get("setting")
    const wrapped = handlers.map((h) =>
      typeof h === "function" && h.length < 4
        ? (req, res, next) => Promise.resolve(h(req, res, next)).catch(next)
        : h
    );
    return original(path, ...wrapped);
  };
}

// Log de toda requisição: método, caminho e status (ajuda a achar onde o cliente trava)
app.use((req, res, next) => {
  const t = Date.now();
  res.on("finish", () => {
    Console.log("HTTP", `${req.method} ${req.originalUrl.split("?")[0]} -> ${res.statusCode} (${Date.now() - t}ms)`);
  });
  next();
});

// Nenhuma requisição fica sem resposta por mais de 20s
app.use((req, res, next) => {
  res.setTimeout(20000, () => {
    if (!res.headersSent) res.status(504).json({ message: "Gateway timeout" });
  });
  next();
});

process.on("unhandledRejection", (err) => Console.error("Process", "unhandledRejection:", err));
process.on("uncaughtException", (err) => Console.error("Process", "uncaughtException:", err));
const Title = "StumbleLizzy";
const PORT = process.env.PORT || 8080;
const IsMaintenanceActive = false;
app.use(express.text({ type: "*/*" }));
app.use((req, res, next) => {
  if (typeof req.body === "string") {
    try {
      req.body = JSON.parse(req.body);
    } catch {
    }
  }
  next();
});
app.post("/party/update", handlePartyUpdate);
app.use(express.json());
app.get('/user/tournaments', async (req, res) => {
    try {
        const userId = parseInt(req.query.userId);
        const deviceId = req.query.deviceId;
        if (!userId && !deviceId) return res.status(400).json({ error: 'userId or deviceId required' });
        const user = userId
            ? await UserModel.findById(userId)
            : await UserModel.findByDeviceId(deviceId);
        if (!user) return res.status(404).json({ error: 'User not found' });
        res.json({ tournamentsWon: user.tournamentsWon ?? 0 });
    } catch (err) {
        Console.error('Tournaments', 'Fetch error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
});

app.get("/game-events/me", EventsController.getActive);
app.get("/game-events/list", EventsController.getActive);
app.get("/game-events/all", EventsController.getActive);
app.get("/game-events/v1/list", EventsController.getActive);
app.get("/game-events/v2/list", EventsController.getActive);
app.post("/game-events/join/", EventsController.join);

app.use((req, res, next) => {
 
  if (IsMaintenanceActive) {
    return res.status(503).json({
        status: "Maintenance",
        message: "servers OFF"
      });
  }

  
  next();
});
app.get('/version/get', (req, res) => {
  const version = '1.6.1';
  const encrypted = CryptoUtils.Encrypt(version);
  res.json(encrypted);
});

app.use(authenticate);

// O histórico ainda não é gravado por esta backend; devolve os mapas salvos no usuário ou uma lista vazia.
app.get("/custom-maps/recently-played", (req, res) => {
  const recentMaps = req.user?.recentlyPlayedCustomMaps;
  return res.status(200).json(Array.isArray(recentMaps) ? recentMaps : []);
});

function readRequestParams(req) {
  let body = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      body = Object.fromEntries(new URLSearchParams(body));
    }
  }
  return {
    ...(req.query || {}),
    ...(body && typeof body === "object" ? body : {})
  };
}

function pusherSign(secret, data) {
  return crypto.createHmac("sha256", secret).update(data).digest("hex");
}

function authenticatePusher(req, res) {
  const params = readRequestParams(req);
  const socketId = String(params.socket_id || params.socketId || "").trim();
  const channelName = String(params.channel_name || params.channelName || "").trim();
  const appKey = process.env.PUSHER_APP_KEY;
  const appSecret = process.env.PUSHER_APP_SECRET;

  if (!req.user) return res.status(401).json({ error: "unauthorized" });
  if (!socketId) {
    Console.error("PusherAuth", `socket_id ausente. content-type=${req.headers["content-type"]} chaves=${Object.keys(params).join(",") || "(nenhuma)"}`);
    return res.status(400).json({ error: "socket_id is required" });
  }
  if (!appKey || !appSecret) {
    Console.error("PusherAuth", "PUSHER_APP_KEY/PUSHER_APP_SECRET não configurados.");
    return res.status(503).json({ error: "pusher_auth_not_configured" });
  }

  const userId = String(req.user.stumbleId || req.user.id || req.user.deviceId);
  const username = req.user.username || "Player";

  // Autenticação do usuário (signin): chega só o socket_id
  if (!channelName) {
    Console.log("PusherAuth", `signin (user auth) user=${username} socket=${socketId}`);
    const userData = JSON.stringify({ id: userId, user_info: { username } });
    return res.status(200).json({
      auth: `${appKey}:${pusherSign(appSecret, `${socketId}::user::${userData}`)}`,
      user_data: userData
    });
  }

  // Autorização de canal (público, private-, presence-)
  Console.log("PusherAuth", `canal=${channelName} user=${username} socket=${socketId}`);
  const response = { auth: "" };
  let signedData = `${socketId}:${channelName}`;
  if (channelName.startsWith("presence-")) {
    const channelData = JSON.stringify({ user_id: userId, user_info: { username } });
    response.channel_data = channelData;
    signedData += `:${channelData}`;
  }
  response.auth = `${appKey}:${pusherSign(appSecret, signedData)}`;
  return res.status(200).json(response);
}

app.post("/pusher/authenticate", authenticatePusher);
app.get("/pusher/authenticate", authenticatePusher);
app.post("/pusher/authorize", authenticatePusher);
app.get("/pusher/authorize", authenticatePusher);

app.get("/photon/auth", VerifyPhoton);
app.post("/photon/auth", VerifyPhoton);
app.get("/photon/get", getAppId);
app.get("/onlinecheck", OnlineCheck);
app.get("/matchmaking/filter", MatchmakingController.getMatchmakingFilter);
app.post('/user/login', UserController.login);
app.get('/user/config', sendShared);
app.get('/usersettings', UserController.getSettings);
app.post('/user/updateusername', UserController.updateUsername);
app.post('/user/update', UserController.updateUsername);
app.put('/user/v2/updateusername', UserController.updateUsername);
app.get('/user/deleteaccount', UserController.deleteAccount);
app.post('/user/linkplatform', UserController.linkPlatform);
app.post('/user/unlinkplatform', UserController.unlinkPlatform);
app.get("/shared/:version/:type", sendShared);
app.post('/user/profile', UserController.getProfile);
app.post('/user-equipped-cosmetics/update', UserController.updateCosmetics);
app.post('/user/cosmetics/addskin', UserController.addSkin);
app.post('/user/inventory/selection', UserController.setEquippedCosmetic);
app.get('/round/finish/:round', RoundController.finishRound);
app.get('/round/finishv2/:round', RoundController.finishRound);
app.post("/round/finish/v3/:region/:appid/:jwt", RoundController.finishRound)
app.post('/round/customroundfinish/:region/:appid/:naosei', RoundController.finishCustomRound);
app.post('/round/finish/v4/:round', RoundController.finishRoundV4);
app.post('/round/eventfinish/v4/:round', RoundController.finishRoundV4);
app.post('/round/eventfinish/v3/:region/:appid/:jwt/:eventId', RoundController.finishEventRoundV3);
app.get('/battlepass', BattlePassController.getBattlePass);
app.post('/battlepass/claimv3', BattlePassController.claimReward);
app.get('/battlepass/purchasev2', BattlePassController.purchaseBattlePass);
app.post('/battlepass/complete', BattlePassController.completeBattlePass);
app.get('/economy/purchase/:item', EconomyController.purchase); 
app.get('/economy/purchasegacha/:itemId/:count', EconomyController.purchaseGasha); 
app.get('/economy/purchasegacha/:itemId', EconomyController.purchaseGasha); 
app.get('/economy/purchaseluckyspin', EconomyController.purchaseLuckySpin); 
app.get('/economy/purchasedrop/:wheelId/:itemId/:count', EconomyController.purchaseDrop); 
app.get('/economy/purchasedrop/:itemId/:count', EconomyController.purchaseDrop); 
app.post('/economy/purchaseluckyspinwheel', EconomyController.purchaseLuckySpinWheel);
app.post('/economy/purchaseluckyspinwheel/:wheelId', EconomyController.purchaseLuckySpinWheel);
app.get('/economy/purchaseluckyspinwheel/:wheelId', EconomyController.purchaseLuckySpinWheel);
app.post('/economy/:currencyType/give/:amount', EconomyController.giveCurrency); 
app.get('/missions', MissionsController.getMissions);
app.post('/missions/:missionId/rewards/claim/v2', MissionsController.claimMissionReward);
app.post('/missions/objective/:objectiveId/:milestoneId/rewards/claim/v2', MissionsController.claimMilestoneReward);
app.post('/friends/request/accept', FriendsController.add);
app.delete('/friends/:UserId', FriendsController.remove);
app.get('/friends', FriendsController.list);
app.post('/friends/search', FriendsController.search);
app.post('/friends/request', FriendsController.request);
app.post('/friends/accept', FriendsController.accept);
app.post('/friends/request/decline', FriendsController.reject);
app.post('/friends/cancel', FriendsController.cancel);
app.get('/friends/request', FriendsController.pending);
app.get("/game-events/me", EventsController.getActive);
app.post("/game-events/join/", EventsController.join);
app.get("/user/news", NewsController.GetNews);
app.post("/news", NewsController.CreateNews);
app.post('/analytics', AnalyticsController.analytic);
app.get('/highscore/:type/list/', UserController.getHighscore);
app.get("/social/interactions", SocialController.getInteractions);
app.post("/user/cheat", CheatController.reportCheat);
app.post("/user/creator-codes", CreatorCodeController.support);
app.get("/user/creator-codes", CreatorCodeController.getCreator);
app.get("/admin/autorizados", sendADM);
app.get("/tournamentx/active", TournamentXController.getActive);
app.get("/tournamentx/active/v2", TournamentXController.getActive);
app.get("/tournamentx/seasons", TournamentXController.getSeasons);
app.get("/tournamentx/season/:seasonId/progress", TournamentXController.getSeasonProgress);
app.post("/tournamentx/season/:seasonId/claim/:awardId", TournamentXController.claimSeasonReward);
app.post("/tournamentx/:tournamentId/join", TournamentXController.join);
app.post("/tournamentx/:tournamentId/join/v2", TournamentXController.join);
app.post("/tournamentx/:tournamentId/leave", TournamentXController.leave);
app.post("/tournamentx/:tournamentId/leave/v2", TournamentXController.leave);
app.post("/round/tournament/finish/v2", TournamentXController.finish); 

// Rotas que o cliente chama e davam 404 (respostas vazias para o cliente nao travar/logar erro)
app.get("/economy/offers/purchasedV2", (req, res) => res.status(200).json({ Offers: {}, offers: {}, PurchasedOffers: {}, purchasedOffers: {} }));
app.get("/collection-events/me", (req, res) => res.status(200).json({ collectionEvents: [], CollectionEvents: [], events: [], Events: [] }));
app.get("/user/steampricesv2", (req, res) => res.sendStatus(404));
app.get("/api/v1/ping", async (req, res) => {
  res.status(200).send("OK");
});

app.use(errorControll);

app.listen(PORT, () => {
  const tournamentStartTime = TournamentXController.resetTimers();
  Console.log("TournamentX", `Temporizador reiniciado na inicialização: ${tournamentStartTime.toISOString()}`);
  const currentDate = new Date().toLocaleString().replace(",", " |");
  console.clear();
  console.clear();
  Console.log(`Server ${process.env.version}`, `[${Title}] | ${currentDate} | ${CryptoUtils.SessionToken()}`);
  Console.log(`Server ${process.env.version}`, `Current port ${PORT}`);
  const encrypted = CryptoUtils.Encrypt("Testing Encrypt");
  Console.log("Encrypted:", encrypted);
  Console.log("Encrypted length:", encrypted.length);
  const decrypted = CryptoUtils.Decrypt(encrypted);
  Console.log("Decrypted:", decrypted);
});
