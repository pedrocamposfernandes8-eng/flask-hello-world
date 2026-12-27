const express = require('express');
const { MongoClient, ObjectId } = require('mongodb');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const Console = require("./ConsoleUtils");
const dotenv = require('dotenv');
dotenv.config();
const CryptoUtils = require("./CryptoUtils");
const axios = require('axios');
const { v4: uuidv4 } = require('uuid');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

// App ID do Photon usado em TODOS os lugares (shared.json + /photon/get).
// Troque pelo App ID do SEU app em dashboard.photonengine.com, ou defina PHOTON_APP_ID no .env.
const PHOTON_APP_ID_DEFAULT = "1bc0d9b0-ea05-4eec-9ca0-c28d5b678b58";

function applyPhotonAppId(data) {
  try {
    const appId = process.env.PHOTON_APP_ID || PHOTON_APP_ID_DEFAULT;
    const ps = data && data.PhotonSettings;
    if (ps && Array.isArray(ps.PhotonAppIdMappers)) {
      ps.PhotonAppIdMappers = ps.PhotonAppIdMappers.map((m) => ({ ...m, AppId: appId }));
    }
  } catch (e) {}
  return data;
}


// O cliente nao tem RarityDef "MYTHICAL" (so MYTHIC) -> "RarityDef not found for MYTHICAL"
function normalizeRarities(data) {
  try {
    for (const key of ['Skins_v4', 'Emotes_v2', 'Animations_v2', 'Footsteps_v2']) {
      if (Array.isArray(data?.[key])) {
        for (const item of data[key]) {
          if (item && String(item.Rarity).toUpperCase() === 'MYTHICAL') item.Rarity = 'MYTHIC';
        }
      }
    }
  } catch (e) {}
  return data;
}

function removeEpicEmoteWheel(data) {
  try {
    if (Array.isArray(data?.ShopDef?.Gachas)) {
      data.ShopDef.Gachas = data.ShopDef.Gachas.filter(item =>
        String(item?.Id || '').toLowerCase() !== 'epic_emote_wheel' &&
        String(item?.PurchasableItem || '').toLowerCase() !== 'epic_emote_wheel'
      );
    }
    if (Array.isArray(data?.PurchasableItems)) {
      data.PurchasableItems = data.PurchasableItems.filter(item =>
        String(item?.Name || '').toLowerCase() !== 'epic_emote_wheel'
      );
    }
  } catch (e) {}
  return data;
}

// Todas as roletas comuns (Gacha) seguem o formato que funciona neste cliente: 32 entradas.
// Roletas menores sao repetidas ciclicamente e a chance de cada premio e dividida entre as copias (total identico).
// A Lucky Spin nao e alterada. Idempotente: roletas que ja tem 32 ou mais entradas ficam como estao.
function expandGachaWheelsTo32(data) {
  try {
    const defs = data && data.ShopDef && data.ShopDef.Gachas;
    const items = data && data.PurchasableItems;
    if (!Array.isArray(defs) || !Array.isArray(items)) return data;
    for (const def of defs) {
      const item = items.find(x => String(x && x.Source || '').toLowerCase() === 'gacha' &&
        (x.Name === def.PurchasableItem || x.Name === def.Id));
      if (!item || !Array.isArray(item.rewards) || !Array.isArray(def.RotationItemList)) continue;
      const n = item.rewards.length;
      if (n === 0 || n >= 32 || def.RotationItemList.length !== n) continue;
      const copies = new Array(n).fill(0);
      for (let i = 0; i < 32; i++) copies[i % n]++;
      item.rewards = Array.from({ length: 32 }, (_, i) => {
        const src = item.rewards[i % n];
        return { ...src, chance: Number(src.chance) / copies[i % n] };
      });
      def.RotationItemList = item.rewards.map(r => r.typeInfo);
    }
  } catch (e) {}
  return data;
}

function getSharedData() {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'shared.json'), 'utf8'));
    const out = applyPhotonAppId(expandGachaWheelsTo32(removeEpicEmoteWheel(normalizeRarities(data))));
    // NAO injetar GameEvents aqui: o cliente rejeita o shared e volta pro login em loop.
    return out;
  } catch (e) {
    const out = applyPhotonAppId(expandGachaWheelsTo32(removeEpicEmoteWheel(SharedData)));
    return out;
  }
}

const SharedUtils = require("./SharedUtils.js");
const SharedData = expandGachaWheelsTo32(removeEpicEmoteWheel(normalizeRarities(require("./shared.json"))));

// Relê o shared.json do disco para dentro do objeto em memória (usado quando uma roleta
// nova é gravada pelo bot, para o giro valer sem reiniciar o app).
function reloadSharedData() {
  const fresh = getSharedData();
  for (const key of Object.keys(SharedData)) delete SharedData[key];
  Object.assign(SharedData, fresh);
  return SharedData;
}
const ACTION_EMOTE_ID_MAP = new Map(
  (SharedData.ActionEmotes?.ActionEmotes || [])
    .filter(item => typeof item?.OldSocialEmoteId === 'string' && typeof item?.Id === 'string')
    .map(item => [item.OldSocialEmoteId, item.Id])
);
const ACTION_EMOTE_IDS = new Set([
  ...ACTION_EMOTE_ID_MAP.keys(),
  ...ACTION_EMOTE_ID_MAP.values()
]);

class Database {
  constructor() {
    this.mongoUri = process.env.mongoUri;
    this.dbName = "StumbleLizzy";
    this.client = null;
    this.db = null;
    this.collections = {
      Users: null,
      Analytics: null,
      News: null,
      Events: null,
      BattlePasses: null,
      Skins: null,
      Missions: null,
      PurchasableItems: null,
      Animations: null,
      Emotes: null,
      Footsteps: null,
      TournamentsX: null,
      Anticheat: null,
      Parties: null,
      CreatorCodes: null
    };
  }

  async connect() {
    this.client = new MongoClient(this.mongoUri);
    await this.client.connect();
    this.db = this.client.db(this.dbName);

    this.collections.Users = this.db.collection("Users");
    this.collections.Analytics = this.db.collection("Analytics");
    this.collections.News = this.db.collection("News");
    this.collections.Events = this.db.collection("Events");
    this.collections.BattlePasses = this.db.collection("BattlePasses");
    this.collections.Skins = this.db.collection("Skins");
    this.collections.Missions = this.db.collection("Missions");
    this.collections.PurchasableItems = this.db.collection("PurchasableItems");
    this.collections.Animations = this.db.collection("Animations");
    this.collections.Emotes = this.db.collection("Emotes");
    this.collections.Footsteps = this.db.collection("Footsteps");
    this.collections.TournamentsX = this.db.collection("TournamentsX");
    this.collections.Anticheat = this.db.collection("Anticheat");
    this.collections.Parties = this.db.collection("Parties");
    this.collections.CreatorCodes = this.db.collection("CreatorCodes");
    
    this.checkOnlineUsers().catch(() => {});
    try {
      await this.createIndexes();
    } catch (err) {
      Console.error("Database", "Erro ao criar índices (seguindo mesmo assim):", err.message);
    }
    this.autoPopulateSharedData().catch(() => {});


    

    Console.log("Database", "Connected to database");
  }

  async createIndexes() {
    await this.collections.Users.createIndexes([
      { key: { deviceId: 1 }, unique: true, sparse: true },
      { key: { stumbleId: 1 }, unique: true, sparse: true },
      { key: { username: 1 }, unique: true, sparse: true },
      { key: { friends: 1 } },
      { key: { sentFriendRequests: 1 } },
      { key: { receivedFriendRequests: 1 } },
      { key: { "balances.name": 1 } }
    ]);

    await this.collections.Events.createIndex({ StartDateTime: 1, EndDateTime: 1 });
    await this.collections.BattlePasses.createIndex({ PassID: 1 });
    await this.collections.Skins.createIndex({ SkinID: 1 });
  }

  async autoPopulateSharedData() {
    try {
      if (SharedData.Skins_v4?.length > 0) {
        await this.collections.Skins.deleteMany({});
        await this.collections.Skins.insertMany(SharedData.Skins_v4.map(x => ({ ...x })));
      }

      if (SharedData.Animations_v2?.length > 0) {
        await this.collections.Animations.deleteMany({});
        await this.collections.Animations.insertMany(SharedData.Animations_v2.map(x => ({ ...x })));
      }

      if (SharedData.Emotes_v2?.length > 0) {
        await this.collections.Emotes.deleteMany({});
        await this.collections.Emotes.insertMany(SharedData.Emotes_v2.map(x => ({ ...x })));
      }

      if (SharedData.Footsteps_v2?.length > 0) {
        await this.collections.Footsteps.deleteMany({});
        await this.collections.Footsteps.insertMany(SharedData.Footsteps_v2.map(x => ({ ...x })));
      }
    } catch (error) {
      Console.error("Populate", "Erro ao popular coleções:", error);
    }
  }

  async autoPopulateTournaments() {
    try {
      const exists = await this.collections.TournamentsX.findOne({ id: 400 });
      if (!exists) {
        await this.collections.TournamentsX.insertOne({
          id: 1,
          type: 1,
          isEnabled: true,
          minVersion: "0.56",
          startTime: new Date("2026-07-24T10:00:00Z"),
          endTime: new Date("2030-08-07T10:00:00Z"),
          nameKey: "Ranked 1x1",
          descriptionKey: "RANKED_TOURNAMENT_DESC",
          listItemBackgroundImage: "Ranked_Background_Image_Tournaments_Card",
          detailsPanelBackgroundImage: "Ranked_Background_Image_Tournaments",
          prizeBannerColour: "#00FFCC",
          headerColour: "#00FFCC",
          mapListGradientColourTop: "#00FFCC",
          mapListGradientColourBottom: "#006666",
          listPriority: 0,
          minPlayers: 2,
          maxPlayers: 2,
          maxRounds: 1,
          minMatchmakingSeconds: 0,
          entryCurrencyType: "gems",
          entryCurrencyCost: 30,
          entryCurrencyType2: "tournament_ticket_rare",
          entryCurrencyCost2: 0,
          areEmotesRestricted: false,
          prohibitedEmotes: [],
          detailsPanelBorderColourTop: "#00FFCC",
          detailsPanelBorderColourBottom: "#006666",
          colourData: {
            detailsPanelMainColour: "#00CC99",
            detailsPanelBorderColour: "#00FFCC",
            headerGradientRight: "#00CC99",
            headerGradientLeft: "#00FFCC",
            infoWidgetsGradientRight: "#00CC99",
            infoWidgetsGradientLeft: "#009977",
            infoWidgetsBorderColour: "#00FFCC"
          },
          rounds: [
            {
              roundOrder: 1,
              maxPlayersToProgress: 1,
              minPlayersPerMatch: 2,
              maxPlayersPerMatch: 2,
              areLevelsRestricted: true,
              permittedLevels: ["level19_block"]
            }
          ],
          awards: [
            { placementRangeLowest: 1, placementRangeHighest: 1, awardId: 1, type: "XP", amount: 200 },
            { placementRangeLowest: 1, placementRangeHighest: 1, awardId: 2, type: "TROPHIES", amount: 15 },
            { placementRangeLowest: 1, placementRangeHighest: 1, awardId: 3, type: "TOURNAMENTXP", amount: 50 },
            { placementRangeLowest: 1, placementRangeHighest: 1, awardId: 4, type: "CROWNS", amount: 1 }
          ],
          players: []
        });
      }
    } catch (err) {
      Console.error("TournamentX", "Erro ao criar torneio padrão:", err);
    }
  }

  async checkOnlineUsers() {
  const minuto = 15 * 60 * 1000
  const now = new Date()

  try {
    const onlineUsers = await this.collections.Users.find({
      lastLogin: { $gte: new Date(now - minuto) }
    }).toArray()

    if (!onlineUsers.length) return

    const userCount = onlineUsers.length

    const webhookUrl = process.env.WebhookUrl
    if (!webhookUrl) return

    const embed = {
      title: "🟢 Usuários Online",
      description: `Há **${userCount}** usuarios online nos últimos 15 minutos.`,
      color: 0x00ff00,
      footer: { text: "League - Status Online" },
      timestamp: new Date().toISOString()
    }

    await axios.post(webhookUrl, {
      embeds: [embed]
    }, { timeout: 5000 })

  } catch (err) {
    console.error("Erro ao enviar webhook de usuários online:", err)
  }
}


  async getUserByQuery(query) {
    return await this.collections.Users.findOne(query);
  }

  

  async updateUser(query, updates) {
    await this.collections.Users.updateOne(query, { $set: updates });
    return await this.getUserByQuery(query);
  }

  async addToUserArray(query, arrayField, value) {
    return await this.collections.Users.updateOne(query, { $addToSet: { [arrayField]: value } });
  }

  async incrementUserBalance(query, currency, amount) {
    const user = await this.getUserByQuery(query);
    if (!user) {
        throw new Error("User not found");
    }

    const currentBalance = user.balances.find(b => b.name === currency);
    const currentAmount = currentBalance ? currentBalance.amount : 0;
    
    const newAmount = currentAmount + amount;
    const finalAmount = Math.max(0, newAmount);

    if (currentBalance) {
        const result = await this.collections.Users.updateOne(
            { ...query, "balances.name": currency },
            { $set: { "balances.$.amount": finalAmount } }
        );

        return result;
    } else if (amount > 0) {
        await this.collections.Users.updateOne(query, {
            $push: { balances: { name: currency, amount: finalAmount } }
        });
        
        return { matchedCount: 1, modifiedCount: 1 };
    } else {
        return { matchedCount: 0, modifiedCount: 0 };
    }
}

  async createUser(userData) {
    const result = await this.collections.Users.insertOne(userData);
    return { ...userData, _id: result.insertedId };
  }

  async getActiveEvents() {
    const now = new Date();
    return await this.collections.Events.find({
      StartDateTime: { $lte: now },
      EndDateTime: { $gte: now }
    }).toArray();
  }

  async getBattlePass(passId) {
    return await this.collections.BattlePasses.findOne({ PassID: passId });
  }

  async getSkinInfo(skinId) {
    return await this.collections.Skins.findOne({ SkinID: skinId });
  }

  async getMissionInfo(missionId) {
    return await this.collections.Missions.findOne({ Id: missionId });
  }

  async getPurchasableItem(itemId) {
    return await this.collections.PurchasableItems.findOne({ Name: itemId });
  }
}


const database = new Database();
// Nunca encerra o processo por falha no banco: tenta reconectar a cada 10s.
// Assim uma oscilacao do Mongo nao derruba a URL do jogo.
(async function connectDatabaseWithRetry(attempt = 1) {
  try {
    await database.connect();
    if (attempt > 1) console.log(`Database conectado apos ${attempt} tentativas.`);
  } catch (err) {
    console.error(`Database connection error (tentativa ${attempt}):`, err && err.message ? err.message : err);
    setTimeout(() => connectDatabaseWithRetry(attempt + 1), 10000);
  }
})();

class UserModel {
  // O cliente mostra o stumbleId no perfil do jogador: geramos apenas numeros.
  static async generateNumericStumbleId() {
    for (let i = 0; i < 25; i++) {
      const candidate = String(Math.floor(100000 + Math.random() * 900000));
      const exists = await database.getUserByQuery({ stumbleId: candidate });
      if (!exists) return candidate;
    }
    return String(Date.now()).slice(-6);
  }

  static async create(ip, deviceId, platformData = {}) {
  const now = new Date();
  const userId = Math.floor(100000 + Math.random() * 900000);
  const numericStumbleId = await UserModel.generateNumericStumbleId();
  // O nome mostra o ID do jogador (o mesmo numero que aparece no perfil).
  const username = '.gg/stumblepity<color=#00FFFF><sup> ' + userId;
  
  let ipCountry = 'US';
  let ipRegion = 'NA';
  
  try {
    const response = await axios.get(`https://ipapi.co/${ip}/json/`, { timeout: 3000 });
    if (response.data && response.data.country_code) {
      ipCountry = response.data.country_code;
      ipRegion = response.data.continent_code || 'NA';
    }
  } catch (error) {
    console.error('Erro ao detectar localização do IP:', error.message);
    ipCountry = 'US';
    ipRegion = 'NA';
  }

  const user = {
    id: userId,
    deviceId,
    stumbleId: numericStumbleId,
    username,
    country: ipCountry,
    region: ipRegion,
    token: CryptoUtils.SessionToken(),
    version: platformData.Version || "0.1",
    ip,
    creationDate: now,
    last: now,
    newsVersion: 0,
    skillRating: 0,
    experience: 0,
    crowns: 0,
    hiddenRating: 0,
    isBanned: false,
    inventory: [{
      userId,
      itemId: 803,
      itemType: "DUPLICATE_BANK",
      item: "CONFIG_VERSION",
      amount: 3
    }],
    skins: ["SKIN1", "SKIN2"],
    emotes: ["emote_cry", "emote_hi", "emote_gg", "emote_haha", "emote_happy"],
    actionEmotes: [],
    animations: ["animation1"],
    footsteps: ["footsteps_smoke"],
    friends: [],
    sentFriendRequests: [],
    receivedFriendRequests: [],
    hasBattlePass: false,
    passTokens: 0,
    freePassRewards: [],
    premiumPassRewards: [],
    balances: [
      { name: "coins", amount: 101, secondsSince: 0, secondsPerUnit: 0, maxAmount: 0, lastGiven: now },
      { name: "remove_ads", amount: 0, secondsSince: 0, secondsPerUnit: 0, maxAmount: 2, lastGiven: now },
      { name: "video", amount: 50, secondsSince: 0, secondsPerUnit: 0, maxAmount: 5000, lastGiven: now },
      { name: "gems", amount: 20000, secondsSince: 0, secondsPerUnit: 0, maxAmount: 0, lastGiven: now },
      { name: "video_gems", amount: 10, secondsSince: 0, secondsPerUnit: 5400, maxAmount: 10, lastGiven: now },
      { name: "video_coins", amount: 8, secondsSince: 0, secondsPerUnit: 10800, maxAmount: 8, lastGiven: now },
      { name: "special_video", amount: 3, secondsSince: 0, secondsPerUnit: 28800, maxAmount: 3, lastGiven: now },
      { name: "skin_charge", amount: 0, secondsSince: 0, secondsPerUnit: 0, maxAmount: 5, lastGiven: now },
      { name: "skin_purchase", amount: 7, secondsSince: 0, secondsPerUnit: 86400, maxAmount: 7, lastGiven: now },
      { name: "gem_charge", amount: 0, secondsSince: 0, secondsPerUnit: 0, maxAmount: 3, lastGiven: now },
      { name: "gem_purchase", amount: 1, secondsSince: 0, secondsPerUnit: 86400, maxAmount: 1, lastGiven: now },
      { name: "dust", amount: 5000, secondsSince: 0, secondsPerUnit: 0, maxAmount: 0, lastGiven: now },
      { name: "default_free_spins", amount: 1, secondsSince: 0, secondsPerUnit: 0, maxAmount: 1, lastGiven: new Date(Date.now() - 86400000) },
      { name: "default_free_ad_spins", amount: 16, secondsSince: 0, secondsPerUnit: 0, maxAmount: 16, lastGiven: new Date(Date.now() - 86400000) },
      { name: "remove_interstitial_ads", amount: 0, secondsSince: 0, secondsPerUnit: 0, maxAmount: 2, lastGiven: now },
      { name: "end_of_match", amount: 0, secondsSince: 0, secondsPerUnit: 0, maxAmount: 1, lastGiven: now },
      { name: "end_of_match_event", amount: 0, secondsSince: 0, secondsPerUnit: 0, maxAmount: 1, lastGiven: now },
      { name: "tournament_ticket_rare", amount: 0, secondsSince: 0, secondsPerUnit: 0, maxAmount: 0, lastGiven: now },
      { name: "tournament_ticket_legendary", amount: 0, secondsSince: 0, secondsPerUnit: 0, maxAmount: 0, lastGiven: now },
      { name: "video_coins_02", amount: 5, secondsSince: 0, secondsPerUnit: 28800, maxAmount: 5, lastGiven: now },
      { name: "aes", amount: 0, secondsSince: 0, secondsPerUnit: 0, maxAmount: 0, lastGiven: now },
      { name: "aec", amount: 0, secondsSince: 0, secondsPerUnit: 0, maxAmount: 0, lastGiven: now },
      { name: "ranked_friend_boost", amount: 3, secondsSince: 0, secondsPerUnit: 86400, maxAmount: 3, lastGiven: now },
      { name: "stumble_coins", amount: 0, secondsSince: 0, secondsPerUnit: 0, maxAmount: 0, lastGiven: now },
      { name: "dust_backup", amount: 0, secondsSince: 0, secondsPerUnit: 0, maxAmount: 0, lastGiven: now }
    ],
    Rewards: [],
    availableNewsVersion: 0,
    latestNewsIdBackend: 11698,
    battlePass: {
      freePassRewards: [],
      premiumPassRewards: [],
      passTokens: 0,
      hasPurchased: false,
      passID: 72,
      secondsToEnd: 904064,
      experience: 0,
      slotsClaimed: [],
      hasUsedDiscount: false,
      xpBooster: 0,
      coins: 0,
      hasUsedBonusDiscount: false,
      passDateId: 0
    },
    secondsSinceCreated: 0,
    age: 0,
    kidFriendlyMode: 0,
    termsOfServiceVersion: 0,
    xpRoad: {
      userId,
      xpRoadId: 0,
      lastClaimedLevel: 1,
      isVeteran: true,
      claimedRewardsIds: [],
      hasBeenEnabled: true,
      currentLevelCap: 70,
      isOnboarding: false,
      onboardingFeaturesUnlocked: []
    },
    userFlags: {
      hasUsedFreeNameChange: false,
      hasCoinConversionPopupShown: false,
      hasCoinConversionCompleted: false
    },
    offerSequenceState: [],
    userProfile: {
      userId,
      userName: username,
      country: ipCountry,
      trophies: 0,
      crowns: 0,
      experience: 0,
      hiddenRating: 0,
      isOnline: true,
      lastSeenDate: now.toISOString(),
      skin: "SKIN1",
      nativePlatformName: "android",
      ranked: {
        currentSeasonId: "LIVE_RANKED_SEASON_12",
        currentRankId: 0,
        currentTierIndex: 0
      },
      flags: 0
    },
    featureFlags: [
      'TournamentsX',
      'TournamentsXMeta',
      'Events',
      'FriendsList',
      'GraphicsQualitySettings'
    ],
    googleId: platformData.googleId || '',
    facebookId: platformData.facebookId || '',
    appleId: platformData.appleId || '',
    scopelyId: platformData.scopelyId || '',
    steamTicket: platformData.steamTicket || '',
    equippedCosmetics: {
      skin: 'SKIN1',
      color: 'COLOR1',
      animation: 'animation1',
      footsteps: 'footsteps_smoke',
      emote1: 'emote_cry',
      emote2: 'emote_hi',
      emote3: 'emote_gg',
      emote4: 'emote_haha',
      actionEmote1: 1,
      actionEmote2: 2,
      actionEmote3: 3,
      actionEmote4: 4
    },
    tournamentSeasons: [
      {
        seasonId: 67,
        xp: 0,
        claimedAwards: []
      }
    ]
  };

  return await database.createUser(user);
}
 

  static async findByDeviceId(deviceId) {
    return await database.getUserByQuery({ deviceId });
  }

  static async findByStumbleId(stumbleId) {
    return await database.getUserByQuery({ stumbleId });
  }

  static async findById(id) {
    return await database.getUserByQuery({ id: parseInt(id) });
  }

  static async update(stumbleId, updates) {
    return await database.updateUser({ stumbleId }, updates);
  }

  static async addBalance(deviceId, currency, amount) {
    return await database.incrementUserBalance({ deviceId }, currency, amount);
  }

  static async removeBalance(deviceId, currency, amount) {
    return await database.incrementUserBalance({ deviceId }, currency, -amount);
  }

  static async addSkin(stumbleId, skinId) {
    return await database.addToUserArray({ stumbleId }, 'skins', skinId);
  }

  static async addActionEmote(stumbleId, emoteId) {
    return await database.addToUserArray({ stumbleId }, 'actionEmotes', emoteId);
  }

  static async setEquippedCosmetic(stumbleId, cosmeticType, cosmeticId) {
    const user = await this.findByStumbleId(stumbleId);
    if (!user) throw new Error("User not found");

    const updatedCosmetics = { ...user.equippedCosmetics, [cosmeticType]: cosmeticId };
    return await this.update(stumbleId, { equippedCosmetics: updatedCosmetics });
  }

  static async claimBattlePassSlot(deviceId, slotKey) {
    const user = await this.findByDeviceId(deviceId);
    if (user.battlePass.slotsClaimed.includes(slotKey)) {
      throw new Error("Slot already claimed");
    }

    await database.collections.Users.updateOne(
      { deviceId },
      { $push: { 'battlePass.slotsClaimed': slotKey } }
    );
    return await this.findByDeviceId(deviceId);
  }

  static async addBattlePassExperience(deviceId, xpToAdd) {
    const user = await this.findByDeviceId(deviceId);
    const newXP = (user.battlePass.experience || 0) + xpToAdd;

    await database.collections.Users.updateOne(
      { deviceId },
      { $set: { 'battlePass.experience': newXP } }
    );

    return await this.findByDeviceId(deviceId);
  }

  static async GetHighscore(type, country, start = 0, count = 50) {
    const filter = {};
    const projection = { username: 1, country: 1, _id: 0 };
    let sortField;
    let valueField;

    if (type === "crowns") {
      filter.crowns = { $gt: 0 };
      projection.crowns = 1;
      sortField = "crowns";
      valueField = "Crowns";
    } else if (type === "rank") {
      filter.skillRating = { $gt: 0 };
      projection.skillRating = 1;
      sortField = "skillRating";
      valueField = "SkillRating";
    }

    if (country && country.toLowerCase() !== "") {
      filter.country = country;
    }

    const users = await database.collections.Users
      .find(filter)
      .sort({ [sortField]: -1 })
      .project(projection)
      .skip(parseInt(start))
      .limit(parseInt(count))
      .toArray();


    const scores = users.map(user => {
      const value = type === "crowns" ? user.crowns : user.skillRating;
      return {
        User: {
          Username: user.username,
          Country: user.country || "Unknown",
          [valueField]: value
        }
      };
    });

    return { scores };
  }

  static async getBalanceAmount(user, currency) {
    const balance = user.balances.find(b => b.name === currency);
    return balance ? balance.amount : 0;
  }

  static async getLevel(xp) {
    return Math.floor((xp + 1032700) / 30000) - 9;
  }
}



function getPhotonToken(req) {
  const cleanToken = (value) => {
    if (typeof value !== "string") return null;
    const token = value.replace(/^Bearer\s+/i, "").trim();
    return token.split(".").length === 3 ? token : null;
  };

  const query = req.query || {};
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const namedValues = [
    req.headers.authorization,
    query.PhotonJwt, query.photonJwt, query.photon_jwt,
    query.token, query.Token, query.authToken, query.authorization,
    body.PhotonJwt, body.photonJwt, body.photon_jwt,
    body.token, body.Token, body.authToken, body.authorization
  ];

  for (const value of namedValues) {
    const token = cleanToken(value);
    if (token) return token;
  }

  // Fallback para o nome de parâmetro configurado no painel Photon.
  for (const value of [...Object.values(query), ...Object.values(body)]) {
    const token = cleanToken(value);
    if (token) return token;
  }
  return null;
}

  async function authenticate(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    req.user = null;

    if (req.path == "/user/login" || req.path == "/user/config" || req.path == "/photon/get" || req.path.startsWith("/shared/")) {
      return next();
    }

    // Photon envia o JWT no Authorization; valida-o separadamente do auth JSON do jogo.
    if (req.path === "/photon/auth") {
      const photonToken = getPhotonToken(req);
      Console.log("PhotonAuth", `Callback ${req.method}; JWT recebido: ${photonToken ? "sim" : "não"}`);
      if (!photonToken) return res.status(401).json("PHOTON_TOKEN_MISSING");

      try {
        const claims = jwt.verify(photonToken, process.env.Salt);
        const user = claims.stumbleId
          ? await UserModel.findByStumbleId(claims.stumbleId)
          : null;

        if (!user || user.deviceId !== claims.deviceId || user.username !== claims.username) {
          return res.status(401).json("PHOTON_TOKEN_INVALID");
        }
        if (user.isBanned) return res.status(403).json("BANNED");

        req.user = user;
        return next();
      } catch (err) {
        Console.warn("PhotonAuth", "JWT Photon inválido ou expirado:", err.message);
        return res.status(401).json("PHOTON_TOKEN_INVALID");
      }
    }
   
     if (!authHeader)
    {
      return res.status(401).json("arroganthi");
    } 
 
    let authData = {};
    try {
      authData = JSON.parse(authHeader);
      if (authData && authData.Encrypted) {
        const decrypted = CryptoUtils.Decrypt(authData.Encrypted);
        authData = JSON.parse(decrypted);
      }
    } catch (e) { 
      try {
        const decrypted = CryptoUtils.Decrypt(authHeader);
        authData = JSON.parse(decrypted);
      } catch (err) {
        Console.error("Auth", "Error parsing authorization header:", e.message);
        return res.status(401).json("UNAUTHORIZED");
      }
    }

    const deviceId = authData.DeviceId || "";
    const stumbleId = authData.StumbleId || "";
    const token = authData.Token || "";
    const hash = authData.Hash || "";
    const username = authData.Username || "";
    const id = authData.Id || "";


    const expectedHash = CryptoUtils.CreateRegularHash(
      username,
      id,
      deviceId,
      token,
      stumbleId,
      req.path,
      JSON.stringify(req.body)
    );

     /* if (hash !== expectedHash) {
      console.log("hash errada hahaha q otaro " + expectedHash);
      return res.status(401).json("UNAUTHORIZED");
     } */

    let user = stumbleId
      ? await UserModel.findByStumbleId(stumbleId)
      : null;
    if (!user && deviceId) user = await UserModel.findByDeviceId(deviceId);

     if (!user) {
      Console.log("Auth", `User not found: DeviceId=${deviceId}, StumbleId=${stumbleId}`);
      Console.log("Auth", `User not found: ${expectedHash}`);
      return res.status(404).json("usuario nao encontrado");
    }

    if (user.isBanned)
    {
        return res.status(403).json("BANNED");
    }

    req.user = user;

    Console.log("Auth", `Authenticated user: ${user.username}`);
    next();
  } catch (err) {
    Console.error("Auth", "Error:", err);
    res.status(401).json("UNAUTHORIZED");
  }
}



async function generatePhotonJwt(user) {
  const payload = {
    stumbleId: user.stumbleId,
    deviceId: user.deviceId,
    username: user.username
  };

  const secret = process.env.Salt;
  const options = { expiresIn: '30d', issuer: 'JWTPhoton' };

  return new Promise((resolve, reject) => {
    jwt.sign(payload, secret, options, (err, token) => {
      if (err) reject(err);
      else resolve(token);
    });
  });
}



async function VerifyPhoton(req, res) {
  const user = req.user;
  try {
    if (!user) {
      return res.json({ ResultCode: -1, Message: "User not found" });
    }
    const tokenFromHeader = getPhotonToken(req);
    if (!tokenFromHeader) {
      return res.json({ ResultCode: -1, Message: "Authorization header missing" });
    }

    try {
      const secret = process.env.Salt;
      const decoded = jwt.verify(tokenFromHeader, secret);
      
      if (decoded.stumbleId !== user.stumbleId || 
          decoded.deviceId !== user.deviceId || 
          decoded.username !== user.username) {
        return res.json({ ResultCode: -1, Message: "Token validation failed" });
      }

      return res.json({ ResultCode: 1, UserId: tokenFromHeader });
    } catch (err) {
      return res.json({ ResultCode: -1, Message: "Invalid token" });
    }
  } catch (err) {
    Console.error("VerifyPhoon", "Error:", err);
    return res.status(500).json({ ResultCode: -1, Message: "Internal server error" });
  }
}



class UserController {
  static loginAttempts = new Map();
  static bannedIPs = new Map();
  static bannedDevices = new Map();


static async login(req, res) {
    try {
      const body = (req.body && typeof req.body === "object") ? req.body : {};
      const { DeviceId, StumbleId, Version } = body;
      if (!DeviceId) {
        Console.error("Login", "DeviceId ausente. Tipo do body:", typeof req.body, "| content-type:", req.headers["content-type"], "| inicio:", String(typeof req.body === "string" ? req.body : JSON.stringify(req.body)).slice(0, 120));
        return res.status(400).json({ error: 'deviceid required' });
      }
      Console.log("Login", `Tentativa: DeviceId=${DeviceId} StumbleId=${StumbleId || "-"} Version=${Version}`);

      const clientIp =
        req.headers["x-real-ip"] ||
        (req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
        req.ip ||
        DeviceId;
      
      if (UserController.bannedIPs.has(clientIp)) {
        const banInfo = UserController.bannedIPs.get(clientIp);
        if (Date.now() < banInfo.until) {
          { Console.warn("Login", "Bloqueado (429) ip/device:", clientIp, DeviceId); return res.status(429).json({ error: 'a' }); }
        }
        UserController.bannedIPs.delete(clientIp);
      }

      if (UserController.bannedDevices.has(DeviceId)) {
        const banInfo = UserController.bannedDevices.get(DeviceId);
        if (Date.now() < banInfo.until) {
          { Console.warn("Login", "Bloqueado (429) ip/device:", clientIp, DeviceId); return res.status(429).json({ error: 'a' }); }
        }
        UserController.bannedDevices.delete(DeviceId);
      }

      let user = await UserModel.findByStumbleId(StumbleId);
      if (!user) user = await UserModel.findByDeviceId(DeviceId);

      if (!user) {
        const now = Date.now();
        const attempts = UserController.loginAttempts.get(clientIp) || { count: 0, lastAttempt: now, deviceAttempts: {} };
        
        if (now - attempts.lastAttempt > 60000) {
          attempts.count = 0;
          attempts.deviceAttempts = {};
        }
        
        attempts.count++;
        attempts.lastAttempt = now;
        
        if (!attempts.deviceAttempts[DeviceId]) {
          attempts.deviceAttempts[DeviceId] = 1;
        } else {
          attempts.deviceAttempts[DeviceId]++;
        }
        
        UserController.loginAttempts.set(clientIp, attempts);
        
        if (attempts.count > 5 || attempts.deviceAttempts[DeviceId] > 3) {
          UserController.bannedIPs.set(clientIp, {
            until: now + 15 * 60 * 1000,
            bannedAt: now
          });
          
          UserController.bannedDevices.set(DeviceId, {
            until: now + 15 * 60 * 1000,
            bannedAt: now
          });
          
          { Console.warn("Login", "Bloqueado (429) ip/device:", clientIp, DeviceId); return res.status(429).json({ error: 'a' }); }
        }
        
        user = await UserModel.create(clientIp, DeviceId, { Version });
      } else {
        if (user.isBanned) { Console.warn("Login", "Usuario banido:", user.username); return res.status(403).json("BANNED"); }
        
        UserController.loginAttempts.delete(clientIp);
        
        user = await UserModel.update(user.stumbleId, {
          lastLogin: new Date(),
          version: Version
        });
      }

      // O ID do jogador tem 6 digitos: contas antigas (em letras ou com 10 digitos) sao migradas no login.
      if (user && !/^\d{6}$/.test(String(user.stumbleId || ''))) {
        const numericStumbleId = await UserModel.generateNumericStumbleId();
        await database.collections.Users.updateOne(
          { _id: user._id },
          { $set: { stumbleId: numericStumbleId } }
        );
        user = await UserModel.findByStumbleId(numericStumbleId);
        Console.log("Login", `StumbleId migrado para numerico: ${numericStumbleId}`);
      }

      // O nome padrao mostra o ID do jogador (o mesmo numero que aparece no perfil).
      const namePrefixes = ['.gg/stumbletrix<color=#54C7FF><sup> ', '.gg/sgtruck<color=red><sup> '];
      const namePrefix = user && typeof user.username === 'string'
        ? namePrefixes.find(p => user.username.startsWith(p))
        : null;
      if (user && namePrefix) {
        const suffix = user.username.slice(namePrefix.length).trim();
        const playerId = String(user.id);
        if (suffix !== playerId) {
          const newUsername = namePrefix + playerId;
          try {
            await database.collections.Users.updateOne(
              { _id: user._id },
              { $set: { username: newUsername, 'userProfile.userName': newUsername } }
            );
            user = await UserModel.findByStumbleId(user.stumbleId);
            Console.log("Login", `Nome atualizado com o ID: ${newUsername}`);
          } catch (e) {
            Console.warn("Login", "Nao foi possivel trocar o nome pelo ID:", e.message);
          }
        }
      }

      // Mantem o ID legado em Emotes e grava o ID interno correspondente em ActionEmotes.
      const legacyInEmotes = (Array.isArray(user.emotes) ? user.emotes : [])
        .filter(emoteId => ACTION_EMOTE_ID_MAP.has(emoteId));
      const legacyInActionEmotes = (Array.isArray(user.actionEmotes) ? user.actionEmotes : [])
        .filter(emoteId => ACTION_EMOTE_ID_MAP.has(emoteId));
      const legacyAliases = [...new Set([...legacyInEmotes, ...legacyInActionEmotes])];
      const canonicalActionEmotes = [...new Set(legacyAliases.map(emoteId => ACTION_EMOTE_ID_MAP.get(emoteId)))];
      if (legacyAliases.length > 0) {
        await database.collections.Users.updateOne(
          { stumbleId: user.stumbleId },
          { $addToSet: { emotes: { $each: legacyAliases } } }
        );
        if (canonicalActionEmotes.length > 0) {
          await database.collections.Users.updateOne(
            { stumbleId: user.stumbleId },
            { $addToSet: { actionEmotes: { $each: canonicalActionEmotes } } }
          );
        }
        if (legacyInActionEmotes.length > 0) {
          await database.collections.Users.updateOne(
            { stumbleId: user.stumbleId },
            { $pull: { actionEmotes: { $in: legacyInActionEmotes } } }
          );
        }
        user = await UserModel.findByStumbleId(user.stumbleId);
        Console.log("Login", `Normalized ${legacyAliases.length} legacy emote alias(es) in the account inventories`);
      }

      const token = CryptoUtils.SessionToken();
      const photonJwt = await generatePhotonJwt(user);

      // Rewards e apenas a fila temporaria que anima a roleta; os itens ja foram
      // creditados no inventario/saldo e nao devem ser reapresentados no login.
      user = await UserModel.update(user.stumbleId, { token, photonJwt, Rewards: [] });
      user.ActionEmotes = user.actionEmotes || [];

      // Todas as skins do catalogo ficam desbloqueadas para o jogador.
      const allSkinIds = (SharedData.Skins_v4 || [])
        .map(s => (s && typeof s.SkinID === 'string' ? s.SkinID : null))
        .filter(Boolean);
      if (allSkinIds.length > 0) {
        const ownedSkins = new Set(user.skins || []);
        const missingSkins = allSkinIds.filter(id => !ownedSkins.has(id));
        if (missingSkins.length > 0) {
          const mergedSkins = [...(user.skins || []), ...missingSkins];
          user = await UserModel.update(user.stumbleId, { skins: mergedSkins });
          Console.log('Login', `Skins desbloqueadas: +${missingSkins.length} (total ${mergedSkins.length})`);
        }
      }

      // Emotes, animacoes e pegadas do catalogo tambem ficam desbloqueados para o jogador.
      const collectCatalogIds = (list, keys) => (Array.isArray(list) ? list : [])
        .map(item => {
          if (!item) return null;
          for (const key of keys) {
            if (typeof item[key] === 'string' && item[key].length > 0) return item[key];
          }
          return null;
        })
        .filter(Boolean);

      const unlockCatalog = async (field, ids, label) => {
        if (ids.length === 0) return;
        const owned = new Set(user[field] || []);
        const missing = ids.filter(id => !owned.has(id));
        if (missing.length === 0) return;
        const merged = [...(user[field] || []), ...missing];
        user = await UserModel.update(user.stumbleId, { [field]: merged });
        Console.log('Login', `${label} desbloqueados: +${missing.length} (total ${merged.length})`);
      };

      await unlockCatalog('emotes', collectCatalogIds(SharedData.Emotes_v2, ['ID', 'Id']), 'Emotes');
      await unlockCatalog('animations', collectCatalogIds(SharedData.Animations_v2, ['ID', 'Id', 'AnimationID']), 'Animacoes');
      await unlockCatalog('footsteps', collectCatalogIds(SharedData.Footsteps_v2, ['ID', 'Id', 'FootstepsID']), 'Pegadas');
      await unlockCatalog('actionEmotes', collectCatalogIds(SharedData.ActionEmotes?.ActionEmotes, ['Id', 'ID']), 'ActionEmotes');

const featureFlags = [
        'ActionEmotes',
        'ActionEmotesCustomPartyVisibility',
        'AssignInitialPhotonRegionBasedOnPing',
        'AutomatedShardSources',
        'AvailableCosmetics',
        'BattlePassActivationButton',
        'BattlePassOffer',
        'BattlePassPremiumPopupImprovement',
        'BattlePassSkipButtonOnSections',
        'BattlePassTheme',
        'BattlePassV2',
        'Consensus',
        'ConsoleFreeSpin',
        'CreatorCodes',
        'CreatorsQR',
        'CustomizeEmotesOnCustomPartyLobby',
        'CustomParty',
        'DeltaSharedConfig',
        'DiscoverabilityEvents',
        'DynamicContainer',
        'EndOfMatchRewardedVideo',
        'Events',
        'FriendsList',
        'GameplayAds',
        'GamePlayInGameNotifications',
        'GlobalLTCMetaEvent',
        'GraphicsQualitySettings',
        'HelpshiftConversation',
        'InAppMessageGifting',
        'LateJoinResyncSystem',
        'Leaderboards',
        'LocalNotifications',
        'LootBoxes',
        'MainMenuRevamp',
        'MatchmakingFilter',
        'MemoryFixesSections',
        'MergeParties',
        'NewMatchmaking',
        'Offerwall',
        'OldPurchaserImplementation',
        'OneStopShop',
        'OneStopShop3dAnimations',
        'OneStopShop3dSkins',
        'OneStopShop3dTaunts',
        'ProjectVerano',
        'Pusher',
        'QuantumSystemManagement',
        'RemoteLocalizations',
        'ScopelyAccount',
        'ScopelyAccountApple',
        'IPL_056_Dancefloor',
        'SequentialOffers',
        'Shards',
        'ShardsDuplicateBank',
        'ShopOfferCentering',
        'ShopOfferPurchaseLimitIndicator',
        'SimulationGamePayload',
        'SpecialEmoteFilter',
        'StartupNewFlow',
        'StaticBundles',
        'SteamInventory',
        'TransferAppleIdAuthorization',
        'UsePhotonTicketsEvents',
        'UsePhotonTicketsTournamentsX',
        'UserConfiguration',
        'UserGeneratedContent',
        'UserTimeRecords',
        'WebGLRealMoneyOffers',
        'WorkshopCustomThumbnails',
        'XpRoad',
        'TournamentsX',
        'TournamentsXMeta'
      ]
      Console.log("Login", "User Logged: " + user.username);
      return res.status(200).json({
        User: user,
        PhotonJwt: photonJwt,
        featureFlags: featureFlags
      });

    } catch (err) {
      Console.error('Login', 'Error:', err);
      return res.status(500).json({ error: 'internal server error' });
    }
  }

  static async getConfig(req, res) {
    try {
      const config = {
        _SharedVersion: Number(SharedData._SharedVersion) || 17,
        Versions: {
          AndroidLastVersionAvailable: 0.63
        },
        BattlePassRotation: SharedData.BattlePassRotation || [],
        BattlePassesV3: SharedData.BattlePasses || [],
        RoundLevels_v2: SharedData.RoundLevels_v2 || [],
        Skins_v4: SharedData.Skins_v4 || [],
        MissionObjectives: SharedData.MissionObjectives || [],
        PurchasableItems: getClientPurchasableItems(),
        GameEvents: getAllGameEvents(),
        GameEventProgressions: SharedData.GameEventProgressions || [],
        GameEventXPTypes: SharedData.GameEventXPTypes || [],
        GameEventsLeaderboardRewards: SharedData.GameEventsLeaderboardRewards || [],
        GeneralSettings: SharedData.GeneralSettings || {},
        ShopDef: { ...(SharedData.ShopDef || {}), Gachas: getClientGachaDefinitions() },
        Lootboxes: SharedData.Lootboxes || [],
        Currencies: SharedData.Currencies || [],
        CurrencyMetadata: SharedData.CurrencyMetadata || {},
        RewardPacks: SharedData.RewardPacks || [],
        Emotes_v2: SharedData.Emotes_v2 || [],
        Footsteps_v2: SharedData.Footsteps_v2 || [],
        CosmeticsConfig: SharedData.CosmeticsConfig || {},
        Animations: SharedData.Animations || [],
        Animations_v2: SharedData.Animations_v2 || [],
        AdSettings: SharedData.AdSettings || {},
        AnalyticsSettings: SharedData.AnalyticsSettings || {},
        BackendUrl: SharedData.BackendUrl || "",
        BattlePass: SharedData.BattlePass || {},
        ActionEmotes: SharedData.ActionEmotes || {},
        RankedPlaySettings: SharedData.RankedPlaySettings || {}
      };

      res.json(config);
    } catch (err) {
      Console.error('Config', 'Error:', err);
      res.status(500).json({ message: 'Internal server error' });
    }
  }
   
    static async updateUsername(req, res) {
  try {
    const { Username } = req.body;
    const { user } = req;

    if (!Username || Username.length < 3 || Username.length > 12) {
      return res.status(401).json({ message: 'so pode ter de 3 a 12 carater' });
    }

    if (/[<>{}\[\]()"'\`~#$%^&*=+\\\/|:;,?!]/.test(Username)) {
      return res.status(403).json({ message: 'caracteres invalidos' });
    }

    const existingUser = await database.getUserByQuery({ username: Username });
    if (existingUser) {
      return res.status(409).json({ message: 'Username already taken' });
    }

    const tagItems = user.inventory
      ? user.inventory.filter(i => i.itemType === "TAG" && typeof i.item === "string")
      : [];

    const tagsToAdd = tagItems.map(t => {
      let tag = t.item.replace(/^tag_/, '');
      if (t.amount > 1) tag += `+${t.amount}`;
      return tag;
    });

    let finalUsername = Username;

    if (tagsToAdd.length > 0) {
      finalUsername += " " + tagsToAdd.join(" ");
    }

    const oldNames = Array.isArray(user.oldNames) ? user.oldNames : [];
    oldNames.push({
      name: user.username,
      changedAt: new Date()
    });

    const updates = {
      username: finalUsername,
      "userProfile.userName": finalUsername,
      oldNames: oldNames
    };

    const updatedUser = await UserModel.update(user.stumbleId, updates);
    await UserModel.removeBalance(user.deviceId, "gems", 100);

    console.log(`${user.username} changed username to ${finalUsername}`);

    res.status(200).json({ User: updatedUser });

  } catch (err) {
    console.error("error updating username:", err);
    res.status(500).json({ message: "internal server error" });
  }
}




  static async getSettings(req, res) {
    try {
        const settings = {
            friendIsOnlinePush: true,
            invitedToPartyPush: true,
            partyInviteToastNotification: true,
            partyInviteInGameToastNotification: true
        };
        
        res.json(settings);
    } catch (err) {
        Console.error('Settings', 'Error:', err);
        res.status(500).json({ message: 'Internal server error' });
    }
}

  static async getProfile(req, res) {
    try {
      const { userID } = req.body;
      let user = null;

      if (userID) {
        user = await UserModel.findById(userID);
      }

      if (!user) {
        return res.status(404).json({ message: 'User not found' });
      }

      res.json({ 
        User: user.userProfile
      });
    } catch (err) {
      Console.error('Profile', 'Get error:', err);
      res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async addSkin(req, res) {
    try {
      const { user } = req;
      const { skinId } = req.body;

     console.log("skin", req.body);

      if (!skinId) {
        return res.status(400).json({ message: 'skinId is required' });
      }

      await UserModel.addSkin(user.stumbleId, skinId);
      const updatedUser = await UserModel.findByStumbleId(user.stumbleId);
      res.json({ User: updatedUser });
    } catch (err) {
      Console.error('Cosmetics', 'Add skin error:', err);
      res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async setEquippedCosmetic(req, res) {
    try {
        const { user } = req;
        const { Category, ItemId } = req.body;

        if (!Category || !ItemId) {
            return res.status(400).json({ message: 'falta algo' });
        }

        const updates = {
            equippedCosmetics: {
                ...user.equippedCosmetics,
                [Category]: ItemId
            }
        };

        if (Category === 'Skin') {
            updates['userProfile.skin'] = ItemId;
        }

        const updatedUser = await database.updateUser({ stumbleId: user.stumbleId }, updates);
        res.json({ User: updatedUser });
    } catch (err) {
        Console.error('Cosmetics', 'erro ao setar cosméticos:', err);
        res.status(500).json({ message: 'erro' });
    }
}
   
   
 static async getHighscore(req, res, next) {
  try {
    const { type } = req.params;
    const { start = 0, count = 100, country = 'global' } = req.query;

    const startNum = parseInt(start, 10);
    const countNum = parseInt(count, 10);

    if (!type) {
      return res.status(400).json({ error: "O tipo é necessário" });
    }

    if (isNaN(startNum) || isNaN(countNum)) {
      return res.status(400).json({ error: "Os parâmetros start e count devem ser números" });
    }

    const result = await UserModel.GetHighscore(type, country, startNum, countNum);

    res.json(result);
  } catch (err) {
    next(err);
  }
   }

  static async updateCosmetics(req, res) {
    try {
      const { user } = req;
      const { 
        skin, color, animation, footsteps, 
        emote1, emote2, emote3, emote4,
        actionEmote1, actionEmote2, actionEmote3, actionEmote4 
      } = req.body;

      const updates = {
        equippedCosmetics: {
          skin: skin || user.equippedCosmetics.skin,
          color: color || user.equippedCosmetics.color,
          animation: animation || user.equippedCosmetics.animation,
          footsteps: footsteps || user.equippedCosmetics.footsteps,
          emote1: emote1 || user.equippedCosmetics.emote1,
          emote2: emote2 || user.equippedCosmetics.emote2,
          emote3: emote3 || user.equippedCosmetics.emote3,
          emote4: emote4 || user.equippedCosmetics.emote4,
          actionEmote1: actionEmote1 || user.equippedCosmetics.actionEmote1,
          actionEmote2: actionEmote2 || user.equippedCosmetics.actionEmote2,
          actionEmote3: actionEmote3 || user.equippedCosmetics.actionEmote3,
          actionEmote4: actionEmote4 || user.equippedCosmetics.actionEmote4
        }
      };

      const updatedUser = await UserModel.update(user.stumbleId, updates);
      res.json({ User: updatedUser });
    } catch (err) {
      Console.error('Cosmetics', 'Update error:', err);
      res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async deleteAccount(req, res) {
    try {
      const { user } = req;
      const newUsername = `#${CryptoUtils.GenCaracters(11)}`;
      
      await UserModel.update(user.deviceId, { username: newUsername });
      await database.collections.Users.deleteOne({ deviceId: user.deviceId });
      
      res.json({ message: 'tchauuuuuuu brigado' });
    } catch (err) {
      Console.error('Account', 'Delete error:', err);
      res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async linkPlatform(req, res) {
    try {
      const { platform, platformId } = req.body;
      const { user } = req;
      
      const validPlatforms = ['google', 'apple', 'facebook', 'scopely'];
      if (!validPlatforms.includes(platform)) {
        return res.status(400).json({ message: 'Invalid platform' });
      }

      const platformIdMD5 = CryptoUtils.Hash('md5', platformId || `${platform}-${user.username}-${process.env.Salt}`);
      const updateField = `${platform}Id`;

      const updatedUser = await UserModel.update(user.deviceId, { [updateField]: platformIdMD5 });
      res.json({ User: updatedUser, message: `Successfully linked ${platform} account` });
    } catch (err) {
      Console.error('Platform', 'Link error:', err);
      res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async unlinkPlatform(req, res) {
    try {
      const { platform } = req.body;
      const { user } = req;
      
      const validPlatforms = ['google', 'apple', 'facebook', 'scopely'];
      if (!validPlatforms.includes(platform)) {
        return res.status(400).json({ message: 'Invalid platform' });
      }

      const updateField = `${platform}Id`;
      const updatedUser = await UserModel.update(user.deviceId, { [updateField]: '' });
      
      res.json({ User: updatedUser, message: `Successfully unlinked ${platform} account` });
    } catch (err) {
      Console.error('Platform', 'Unlink error:', err);
      res.status(500).json({ message: 'Internal server error' });
    }
  }
}

class RoundController {
  static async finishRound(req, res) {
    try {
      const { user } = req;
      const { Round } = req.body;


      const rewards = {
        crowns: Round === '3' ? 1 : Round === '2' ? 0 : 0,
        skillRating: Round === '3' ? 20 : Round === '2' ? 10 : 0,
        experience: 100
      };

      const updatedUser = await UserModel.update(user.deviceId, {
        crowns: user.crowns + rewards.crowns,
        skillRating: user.skillRating + rewards.skillRating,
        experience: user.experience + rewards.experience
      });

      res.status(200).json({
        Rewards: rewards
      });
    } catch (err) {
      Console.error('Round', 'Finish error:', err);
      res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async finishCustomRound(req, res) {
    try {
      const { user } = req;
      const { round } = req.params;
Console.log('Round', `Finishing custom round: ${round} for user: ${user.username}`);
      res.json({
        User: user,
        message: 'Custom round finished successfully'
      });
    } catch (err) {
      Console.error('Round', 'Custom finish error:', err);
      res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async finishRoundV4(req, res) {
    try {
      const { user } = req;
      const { round } = req.params;
      const { gameType, variantId } = req.body;

      const gameId = CryptoUtils.CreateGameId(gameType === 'event' ? 'event' : 'regular');
      const levelIds = SharedData.RoundLevels_v2.map(level => level.LevelID).slice(0, 3);

      const roundPayloads = {};
      const placements = {};
      const eliminatedPlayers = [];
      const usersLastRound = {};

      if (round === '1') {
        placements[user.id] = 16;
        usersLastRound[user.id] = 1;
        roundPayloads[1] = {
          EliminatedPlayers: [user.id, ...Array(15).fill(0).map((_, i) => 1000 + i)],
          LevelId: levelIds[0],
          Placements: placements,
          RoundMissionProgression: null,
          Type: "SoloRound"
        };
      } else if (round === '2') {
        placements[user.id] = 8;
        usersLastRound[user.id] = 2;
        roundPayloads[1] = {
          EliminatedPlayers: [],
          LevelId: levelIds[0],
          Placements: placements,
          RoundMissionProgression: null,
          Type: "SoloRound"
        };
        roundPayloads[2] = {
          EliminatedPlayers: [user.id, ...Array(7).fill(0).map((_, i) => 1000 + i)],
          LevelId: levelIds[1],
          Placements: placements,
          RoundMissionProgression: null,
          Type: "SoloRound"
        };
      } else if (round === '3') {
        placements[user.id] = 1;
        usersLastRound[user.id] = 3;
        roundPayloads[1] = {
          EliminatedPlayers: [],
          LevelId: levelIds[0],
          Placements: placements,
          RoundMissionProgression: null,
          Type: "SoloRound"
        };
        roundPayloads[2] = {
          EliminatedPlayers: [],
          LevelId: levelIds[1],
          Placements: placements,
          RoundMissionProgression: null,
          Type: "SoloRound"
        };
        roundPayloads[3] = {
          EliminatedPlayers: [],
          LevelId: levelIds[2],
          Placements: placements,
          RoundMissionProgression: null,
          Type: "SoloRound"
        };
      }

      const clientViewPayload = {
        AverageMmr: null,
        CurrentRound: parseInt(round),
        ExpectedRounds: 3,
        FrameNumber: 7814,
        GameId: gameId,
        GameType: gameType === 'event' ? "Event" : "Regular",
        Placements: null,
        RoundPayloads: roundPayloads,
        StartingUsers: 32,
        UsersLastRound: usersLastRound,
        VariantId: variantId || null
      };

      const rewards = {
        crowns: round === '3' ? 1 : round === '2' ? 0 : 0,
        skillRating: round === '3' ? 20 : round === '2' ? 10 : 0,
        experience: 100
      };

      const updatedUser = await UserModel.update(user.deviceId, {
        crowns: user.crowns + rewards.crowns,
        skillRating: user.skillRating + rewards.skillRating,
        experience: user.experience + rewards.experience
      });

      res.status(200).json({
        ClientViewPayload: clientViewPayload,
        ClientViewPlacements: null,
        FriendsCount: 0,
        LevelIds: levelIds,
        MissionsProgression: {},
        SignedPayload: "",
        User: updatedUser,
        Rewards: rewards
      });
    } catch (err) {
      Console.error('Round', 'FinishV4 error:', err);
      res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async finishEventRoundV3(req, res) {
    try {
      const { user } = req;
      const { region, appid, jwt, eventId } = req.params;
      const finishReq = req.body || {};

      if (!eventId) {
        return res.status(400).json({ message: "eventId requerido" });
      }

      const events = getAllGameEvents();
      const event = events.find(e => e.Id === eventId);
      if (!event) {
        return res.status(404).json({ message: "evento nao encontrado" });
      }

      const now = new Date();
      const start = new Date(event.StartDateTime);
      const end = new Date(event.EndDateTime);
      if (!(start <= now && now <= end)) {
        return res.status(400).json({ message: "evento nao esta ativo" });
      }

      const roundNumber = parseInt(finishReq.Round ?? finishReq.round);
      if (isNaN(roundNumber)) {
        return res.status(400).json({ message: "round invalido" });
      }

      const roundDef = Array.isArray(event.EventRounds)
        ? event.EventRounds.find(r => r.RoundNumber === roundNumber) || event.EventRounds[0]
        : null;

      if (!roundDef) {
        return res.status(400).json({ message: "round nao configurado para evento" });
      }

      let xp = 0;
      let passTokens = 0;
      let trophies = 0;
      let crowns = 0;
      let hiddenRatingDelta = 0;

      const rewardsList = Array.isArray(roundDef.RoundRewards) ? roundDef.RoundRewards : [];
      for (const r of rewardsList) {
        const amount = typeof r.max === "number" ? r.max : (typeof r.min === "number" ? r.min : 0);
        if (r.type === "XP") xp += amount;
        else if (r.type === "PASSTOKENS") passTokens += amount;
        else if (r.type === "TROPHIES") trophies += amount;
        else if (r.type === "CROWNS") crowns += amount;
      }

      const winnerRewardsList = Array.isArray(event.WinnerRewards?.Rewards) ? event.WinnerRewards.Rewards : [];
      for (const r of winnerRewardsList) {
        const amount = typeof r.max === "number" ? r.max : (typeof r.min === "number" ? r.min : 0);
        if (r.type === "XP") xp += amount;
        else if (r.type === "PASSTOKENS") passTokens += amount;
        else if (r.type === "TROPHIES") trophies += amount;
        else if (r.type === "CROWNS") crowns += amount;
      }
      if (typeof event.WinnerHiddenRating === "number") {
        hiddenRatingDelta += event.WinnerHiddenRating;
      }

      const currentCrowns = parseInt(user.userProfile?.crowns ?? user.crowns ?? 0) || 0;
      const currentExperience = parseInt(user.userProfile?.experience ?? user.experience ?? 0) || 0;
      const currentTrophies = parseInt(user.userProfile?.trophies ?? 0) || 0;
      const currentSkill = parseInt(user.skillRating ?? 0) || 0;
      const currentPassTokens = parseInt(user.battlePass?.passTokens ?? user.passTokens ?? 0) || 0;

      const updatedUserProfile = {
        ...(user.userProfile || {}),
        crowns: Math.max(0, currentCrowns + crowns),
        experience: Math.max(0, currentExperience + xp),
        trophies: Math.max(0, currentTrophies + trophies)
      };

      const updatedBattlePass = {
        ...(user.battlePass || {}),
        passTokens: Math.max(0, currentPassTokens + passTokens)
      };

      const updatedUser = await UserModel.update(user.stumbleId, {
        crowns: Math.max(0, (user.crowns || 0) + crowns),
        experience: Math.max(0, (user.experience || 0) + xp),
        skillRating: Math.max(0, currentSkill + trophies + hiddenRatingDelta),
        passTokens: Math.max(0, (user.passTokens || 0) + passTokens),
        battlePass: updatedBattlePass,
        userProfile: updatedUserProfile
      });

      return res.status(200).json({
        EventId: eventId,
        Region: region,
        Rewards: {
          XP: xp,
          PASSTOKENS: passTokens,
          TROPHIES: trophies,
          CROWNS: crowns
        },
        UpdatedUser: updatedUser,
        SignedPayload: finishReq.SignedPayload || ""
      });
    } catch (err) {
      Console.error("GameEvents", "FinishV3 error:", err);
      return res.status(500).json({ message: "erro interno" });
    }
  }
}

class BattlePassController {
  static async getBattlePass(req, res) {
    try {
      const now = new Date();
      const activePass = SharedData.BattlePassRotation.find(pass => {
        const startDate = new Date(pass.StartDate);
        const endDate = new Date(pass.EndDate);
        return startDate <= now && now <= endDate;
      });

      if (!activePass) {
        Console.log("BattlePass", `No active battle pass found`);
        return res.status(404).json({ message: 'No active battle pass found' });
      }

      const battlePass = SharedData.BattlePasses.find(bp => bp.PassID === activePass.PassID);
      if (!battlePass) {
        Console.log("BattlePass", `Battle pass data not found for PassID: ${activePass.PassID}`);
        return res.status(404).json({ message: 'Battle pass data not found' });
      }

      res.json([battlePass]);
    } catch (err) {
      Console.error('BattlePass', 'Get error:', err);
      res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async claimReward(req, res) {
    try {
      const { user } = req;
      const { Page, Section, Slot, IsPremium } = req.body;
      
      if (Page === undefined || Section === undefined || Slot === undefined) {
        Console.log("BattlePass", `Invalid claim request: ${JSON.stringify(req.body)}`);
        return res.status(400).json({ message: 'Page, Section and Slot are required' });
      }

      const slotKey = `${Page},${Section},${Slot}`;
      if (user.battlePass.slotsClaimed.includes(slotKey)) {
        Console.log("BattlePass", `Slot already claimed: ${slotKey}`);
        return res.status(400).json({ message: 'Slot already claimed' });
      }

      await database.collections.Users.updateOne(
        { deviceId: user.deviceId },
        { $push: { 'battlePass.slotsClaimed': slotKey } }  
      );

      const updatedUser = await UserModel.findByDeviceId(user.deviceId);
      res.json({ User: updatedUser });
    } catch (err) {
      Console.error('BattlePass', 'Claim error:', err);
      res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async purchaseBattlePass(req, res) {
    try {
      const { user } = req;

      if (user.battlePass.hasPurchased) {
        Console.log("BattlePass", `User already purchased battle pass: ${user.deviceId}`);
        return res.status(400).json({ message: 'Battle pass already purchased' });
      }

      const gemsBalance = UserModel.getBalanceAmount(user, 'gems');
      if (gemsBalance < 1200) {
        Console.log("BattlePass", `Not enough gems to purchase battle pass: ${user.deviceId}`);
        return res.status(400).json({ message: 'Not enough gems' });
      }

      await UserModel.removeBalance(user.deviceId, 'gems', 1200);
      await UserModel.update(user.deviceId, { 'battlePass.hasPurchased': true });

      const updatedUser = await UserModel.findByDeviceId(user.deviceId);
      res.json({ User: updatedUser });
    } catch (err) {
      Console.error('BattlePass', 'Purchase error:', err);
      res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async completeBattlePass(req, res) {
    try {
      const { user } = req;
      const battlePass = SharedData.BattlePasses[0];

      if (!battlePass) {
        Console.log("BattlePass", `No battle pass data available`);
        return res.status(404).json({ message: 'No battle pass data available' });
      }

      const claimedSlots = user.battlePass.slotsClaimed || [];
      const userCoins = user.battlePass.coins || 0;
      const userExperience = user.battlePass.experience || 0;
      const xpToLevelUp = battlePass.XPToLevelUp || 1000;

      const calculateLevel = (experience) => {
        return Math.floor(experience / xpToLevelUp);
      };

      const playerLevel = calculateLevel(userExperience);

      for (const [pageIndex, page] of battlePass.Content.Pages.entries()) {
        for (const [sectionIndex, section] of page.Sections.entries()) {
          const sectionUnlockLevel = section.UnlockLevel || 0;
          if (playerLevel >= sectionUnlockLevel) {
            for (const [slotIndex, slot] of section.Slots.entries()) {
              const slotKey = `${pageIndex},${sectionIndex},${slotIndex}`;
              if (!claimedSlots.includes(slotKey)) {
                if (userCoins >= slot.UnlockCost && (!slot.IsPremium || user.battlePass.hasPurchased)) {
                  await database.collections.Users.updateOne(
                    { deviceId: user.deviceId },
                    { $push: { 'battlePass.slotsClaimed': slotKey } }
                  );
                }
              }
            }
          }
        }
      }

      const updatedUser = await UserModel.findByDeviceId(user.deviceId);
      res.json({ User: updatedUser });
    } catch (err) {
      Console.error('BattlePass', 'Complete error:', err);
      res.status(500).json({ message: 'Internal server error' });
    }
  }
}


// ---- Helpers de roleta: o premio SEMPRE sai da lista de rewards da roleta (o cliente desenha a roleta com ela) ----
// Recompensas que o cliente nao consegue exibir (icone ausente no addressables do cliente). Edite a lista se precisar.
const UNSUPPORTED_REWARDS = new Set(['SKIN923', 'SKIN924']);
// A configuracao visual e a lista de recompensas precisam ter os mesmos IDs e a mesma ordem.
// O campo Version de ShopDef.Gachas e uma versao da definicao, nao a versao do app.
const SPECIAL_EMOTE_WHEEL_ID = 'special_emote_wheel';
function normalizeWheelName(value) { return String(value || '').trim().toLowerCase(); }
function wheelName(w) { return (w && (w.Name || w.name)) || ''; }
function hasWheelRewards(wheel) { return !!(wheel && Array.isArray(wheel.rewards) && wheel.rewards.length > 0); }

function getGachaPurchasableItem(definition) {
  if (!definition) return null;
  const names = [definition.PurchasableItem, definition.Id]
    .filter(Boolean).map(normalizeWheelName);
  const items = Array.isArray(SharedData.PurchasableItems) ? SharedData.PurchasableItems : [];
  return items.find(item =>
    String(item?.Source || '').toLowerCase() === 'gacha' &&
    names.includes(normalizeWheelName(wheelName(item))) &&
    hasWheelRewards(item)
  ) || null;
}

function isGachaDefinitionSupported(definition) {
  if (!definition || !Array.isArray(definition.RotationItemList) || definition.RotationItemList.length === 0) return false;
  const wheel = getGachaPurchasableItem(definition);
  if (!wheel) return false;
  const rotation = definition.RotationItemList.map(value => String(value));
  const rewards = wheel.rewards;
  if (rotation.length !== rewards.length) return false;
  // A ordem e importante: o cliente converte o indice visual no BackendReward.
  for (let i = 0; i < rotation.length; i++) {
    const reward = rewards[i];
    if (!reward || typeof reward.type !== 'string' || typeof reward.typeInfo !== 'string') return false;
    if (rotation[i] !== reward.typeInfo) return false;
  }
  return true;
}

function getClientGachaDefinitions() {
  const definitions = Array.isArray(SharedData.ShopDef?.Gachas) ? SharedData.ShopDef.Gachas : [];
  return definitions.filter(isGachaDefinitionSupported);
}

function getClientPurchasableItems() {
  const definitions = getClientGachaDefinitions();
  const allowedNames = new Set(definitions.flatMap(definition =>
    [definition.Id, definition.PurchasableItem].filter(Boolean).map(normalizeWheelName)
  ));
  const items = Array.isArray(SharedData.PurchasableItems) ? SharedData.PurchasableItems : [];
  return items.filter(item => {
    if (String(item?.Source || '').toLowerCase() !== 'gacha') return true;
    const name = normalizeWheelName(wheelName(item));
    return allowedNames.has(name) && hasWheelRewards(item);
  });
}

// Resolve qualquer wheel Gacha publicada em ShopDef.Gachas, mesmo quando o cliente envia o Id da definicao.
function findGachaWheel(name) {
  const requested = normalizeWheelName(name);
  if (!requested) return null;
  const definitions = getClientGachaDefinitions();
  const matchingDefinitions = definitions.filter(definition =>
    normalizeWheelName(definition.Id) === requested ||
    normalizeWheelName(definition.PurchasableItem) === requested
  );
  if (matchingDefinitions.length === 1) return getGachaPurchasableItem(matchingDefinitions[0]);
  if (matchingDefinitions.length > 1) return null;

  // Resolve o Name direto somente quando ele pertence a uma definicao validada.
  const definition = definitions.find(entry =>
    normalizeWheelName(entry.Id) === requested ||
    normalizeWheelName(entry.PurchasableItem) === requested
  );
  return definition ? getGachaPurchasableItem(definition) : null;
}

function findGachaDefinitionForWheel(wheelOrName) {
  const requested = normalizeWheelName(typeof wheelOrName === 'string' ? wheelOrName : wheelName(wheelOrName));
  if (!requested) return null;
  const definitions = getClientGachaDefinitions();
  const item = typeof wheelOrName === 'object' && wheelOrName
    ? wheelOrName
    : (Array.isArray(SharedData.PurchasableItems) ? SharedData.PurchasableItems.find(entry => normalizeWheelName(wheelName(entry)) === requested) : null);
  const aliases = new Set([requested]);
  if (item) {
    aliases.add(normalizeWheelName(item.Name));
    aliases.add(normalizeWheelName(item.name));
  }
  return definitions.find(definition =>
    aliases.has(normalizeWheelName(definition?.Id)) ||
    aliases.has(normalizeWheelName(definition?.PurchasableItem))
  ) || null;
}

function findSpecialEmoteWheel() {
  const wheel = (Array.isArray(SharedData.PurchasableItems) ? SharedData.PurchasableItems : [])
    .find(item => normalizeWheelName(wheelName(item)) === SPECIAL_EMOTE_WHEEL_ID &&
      String(item?.Source || '').toLowerCase() === 'gacha' && hasWheelRewards(item));
  const definition = getClientGachaDefinitions().find(item =>
    normalizeWheelName(item?.Id) === SPECIAL_EMOTE_WHEEL_ID ||
    normalizeWheelName(item?.PurchasableItem) === SPECIAL_EMOTE_WHEEL_ID
  );
  return wheel && definition ? { wheel, definition } : null;
}

function findWheel(name) {
  const requested = normalizeWheelName(name);
  if (!requested) return null;
  const lucky = Array.isArray(SharedData.ShopDef?.LuckySpinWheelPurchasableItems)
    ? SharedData.ShopDef.LuckySpinWheelPurchasableItems : [];
  const fromLucky = lucky.find(item => normalizeWheelName(wheelName(item)) === requested && hasWheelRewards(item));
  if (fromLucky) return fromLucky;
  const gacha = findGachaWheel(name);
  if (gacha) return gacha;
  const list = Array.isArray(SharedData.PurchasableItems) ? SharedData.PurchasableItems : [];
  return list.find(item =>
    normalizeWheelName(wheelName(item)) === requested &&
    String(item?.Source || '').toLowerCase() !== 'gacha' &&
    hasWheelRewards(item)
  ) || null;
}

function hasRenderableWheelReward(wheel) {
  return !!(wheel && Array.isArray(wheel.rewards) && wheel.rewards.some(r =>
    r && typeof r.type === 'string' && typeof r.typeInfo === 'string' &&
    !UNSUPPORTED_REWARDS.has(r.typeInfo)
  ));
}

function resolveSkinDropGroup(skin, purchaseId) {
  const rarity = normalizeWheelName(skin?.Rarity);
  const settings = SharedData.GeneralSettings?.DropSettings || {};
  const purchases = Array.isArray(settings.Purchases) ? settings.Purchases : [];
  const dropDefs = Array.isArray(settings.DropDefs_v2) ? settings.DropDefs_v2 : [];
  const purchase = purchases.find(entry => normalizeWheelName(entry?.ID) === normalizeWheelName(purchaseId));
  const dropDef = dropDefs.find(entry => normalizeWheelName(entry?.ID) === rarity);

  if (!purchase || !dropDef) throw new Error(`SKIN_DROP_CONFIG_MISSING:${purchaseId}:${rarity}`);
  const drops = Array.isArray(purchase.Drops) ? purchase.Drops : [];
  const visualDrops = Array.isArray(purchase.VisualDrops) ? purchase.VisualDrops : [];
  if (!drops.some(id => normalizeWheelName(id) === rarity)) {
    throw new Error(`SKIN_DROP_NOT_IN_PURCHASE:${purchaseId}:${rarity}`);
  }
  if (!visualDrops.some(id => normalizeWheelName(id) === rarity)) {
    throw new Error(`SKIN_DROP_NOT_VISUAL:${purchaseId}:${rarity}`);
  }
  const definitionReward = Array.isArray(dropDef.rewards) ? dropDef.rewards[0] : null;
  if (!definitionReward || String(definitionReward.type || '').toUpperCase() !== 'SKIN' ||
      normalizeWheelName(definitionReward.typeInfo) !== rarity) {
    throw new Error(`SKIN_DROP_DEFINITION_MISMATCH:${purchaseId}:${rarity}`);
  }
  return dropDef.ID;
}

// Aceita o ID do item ou o ID da definicao visual da variante (por exemplo, console).
function findLuckyWheel(hint) {
  const lucky = Array.isArray(SharedData.ShopDef?.LuckySpinWheelPurchasableItems)
    ? SharedData.ShopDef.LuckySpinWheelPurchasableItems : [];
  const usable = lucky.filter(hasRenderableWheelReward);
  const requested = normalizeWheelName(hint);
  const definitions = [
    SharedData.ShopDef?.LuckySpinWheel,
    ...(Array.isArray(SharedData.ShopDef?.LuckySpinWheels) ? SharedData.ShopDef.LuckySpinWheels : [])
  ].filter(Boolean);

  if (requested) {
    const exact = usable.find(item => normalizeWheelName(wheelName(item)) === requested);
    if (exact) return exact;
    const definition = definitions.find(entry =>
      normalizeWheelName(entry?.Id) === requested ||
      normalizeWheelName(entry?.LuckySpinWheelPurchasableItem) === requested
    );
    const itemName = definition?.LuckySpinWheelPurchasableItem || definition?.Id;
    if (itemName) {
      const resolved = usable.find(item => normalizeWheelName(wheelName(item)) === normalizeWheelName(itemName));
      if (resolved) return resolved;
    }
    return null;
  }
  const defaultDefinition = SharedData.ShopDef?.LuckySpinWheel;
  const defaultItem = defaultDefinition?.LuckySpinWheelPurchasableItem || defaultDefinition?.Id;
  return (defaultItem && usable.find(item => normalizeWheelName(wheelName(item)) === normalizeWheelName(defaultItem)))
    || usable.find(item => normalizeWheelName(wheelName(item)) === 'lucky_spin_wheel')
    || usable[0] || null;
}

// O cliente pode informar a roleta pela URL, corpo, query ou header. Sem isso, a Lucky Spin padrao seria usada
// por engano e o premio nao corresponderia a roda desenhada (ex.: roleta de emotes especiais).
function getLuckyWheelHint(req) {
  const params = req?.params || {};
  const query = req?.query || {};
  const body = (req?.body && typeof req.body === 'object') ? req.body : {};
  const headers = req?.headers || {};
  const keys = ['itemId', 'ItemId', 'item', 'Item', 'wheelId', 'WheelId', 'wheel_id', 'wheel', 'Wheel',
    'luckySpinWheelId', 'LuckySpinWheelId', 'luckyspinwheelid', 'purchasableItem', 'PurchasableItem', 'purchasable_item'];
  for (const source of [params, body, query]) {
    for (const key of keys) {
      const value = source[key];
      if (typeof value === 'string' && value.trim().length > 0) return value.trim();
    }
  }
  for (const key of ['x-wheel-id', 'x-lucky-spin-wheel-id', 'x-purchasable-item', 'wheel-id']) {
    const value = headers[key];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return '';
}

// Auditoria de giro: mostra no console, para CADA giro, qual roleta foi usada e em que posicao da lista visual
// (VisualDrops) cada DropDefID devolvido ao cliente esta. Indice -1 = o cliente nao acharia o item (index out of range).
function auditSpinRewards(label, purchaseId, rewards, req) {
  try {
    const general = SharedData.GeneralSettings || {};
    const sources = [
      ['DropSettings', general.DropSettings?.Purchases || []],
      ['SkinDrops_v2', general.SkinDrops_v2?.Purchases || []]
    ];
    const id = normalizeWheelName(purchaseId);
    const list = Array.isArray(rewards) ? rewards : [];
    const parts = [];
    let broken = false;
    for (const [sourceName, purchases] of sources) {
      const entry = purchases.find(p => normalizeWheelName(p?.ID) === id);
      if (!entry) { parts.push(`${sourceName}=ausente`); continue; }
      if (!Array.isArray(entry.VisualDrops)) { parts.push(`${sourceName}=SEM_VisualDrops`); broken = true; continue; }
      const visual = entry.VisualDrops.map(normalizeWheelName);
      const indexes = list.map(r => visual.indexOf(normalizeWheelName(r?.DropDefID || r?.DropGroup)));
      if (indexes.some(i => i < 0)) broken = true;
      parts.push(`${sourceName}=visual[${visual.length}] indices=[${indexes.join(',')}]`);
    }
    const dropIds = list.map(r => `${r?.Type}:${r?.TypeInfo}->${r?.DropDefID || 'SEM_DropDefID'}`).join(' | ');
    const line = `${label} url=${req?.originalUrl || '?'} purchase=${purchaseId} ${parts.join(' ')} rewards=${dropIds}`;
    if (broken) Console.warn('SpinAudit', 'PROBLEMA: ' + line);
    else Console.log('SpinAudit', line);
  } catch (e) { /* auditoria nunca pode derrubar o giro */ }
}

async function grantWheelRewards(user, wheel, count, dropGroup) {
  if (!wheel || !Array.isArray(wheel.rewards)) throw new Error('INVALID_WHEEL_CONFIGURATION');
  const dropDefs = SharedData.GeneralSettings?.DropSettings?.DropDefs_v2 || [];
  const normalizeDropId = value => {
    const upper = String(value || '').toUpperCase();
    return normalizeWheelName(upper === 'MYTHICAL' ? 'MYTHIC' : upper);
  };
  const resolveRewardDropGroup = reward => {
    const configuredGroup = reward?.dropGroup;
    if (configuredGroup) {
      const configuredDefinition = dropDefs.find(def => normalizeDropId(def.ID) === normalizeDropId(configuredGroup));
      if (configuredDefinition) return configuredDefinition.ID;
    }
    const type = String(reward?.type || '').toUpperCase();
    const typeInfo = String(reward?.typeInfo || '');
    if (type === 'SKIN') {
      const skin = (SharedData.Skins_v4 || []).find(entry => entry.SkinID === typeInfo);
      const rarity = normalizeDropId(skin?.Rarity);
      const def = dropDefs.find(entry => normalizeDropId(entry.ID) === rarity &&
        (entry.rewards || []).some(item => String(item.type || '').toUpperCase() === 'SKIN' && normalizeDropId(item.typeInfo) === rarity));
      if (def) return def.ID;
    }
    const def = dropDefs.find(entry => (entry.rewards || []).some(item =>
      String(item.type || '').toUpperCase() === type && String(item.typeInfo || '') === typeInfo &&
      (!Number.isFinite(Number(reward?.min)) || Number(item.amount) === Number(reward.min))
    ));
    return def?.ID || null;
  };
  const currentWheelName = normalizeWheelName(wheelName(wheel));
  const duplicateDustAmount = currentWheelName.includes('lucky') ? 5 : 500;
  const isGacha = String(wheel?.Source || '').toLowerCase() === 'gacha';
  const gachaDefinition = findGachaDefinitionForWheel(wheel);
  if (isGacha && (!gachaDefinition || !isGachaDefinitionSupported(gachaDefinition))) {
    throw new Error(`GACHA_VISUAL_CONFIG_MISMATCH:${currentWheelName}`);
  }
  let pool;
  if (gachaDefinition) {
    const rotationItemIds = gachaDefinition.RotationItemList.map(id => String(id));
    const rewardsMatchRotation = wheel.rewards.length === rotationItemIds.length &&
      wheel.rewards.every((reward, index) =>
        reward && typeof reward.type === 'string' &&
        typeof reward.typeInfo === 'string' &&
        reward.typeInfo === rotationItemIds[index]
      );
    if (!rewardsMatchRotation) {
      throw new Error(`GACHA_REWARD_INDEX_MISMATCH:${currentWheelName}`);
    }
    pool = wheel.rewards.slice();

    if (currentWheelName === 'special_emote_gacha') {
      const uniqueRewards = new Map();
      for (const reward of pool) {
        const key = `${String(reward.type || '').toUpperCase()}:${String(reward.typeInfo || '')}`;
        if (!uniqueRewards.has(key)) uniqueRewards.set(key, { ...reward });
      }
      const distinct = Array.from(uniqueRewards.values()).filter(reward =>
        String(reward.type || '').toUpperCase() === 'EMOTE' &&
        typeof reward.typeInfo === 'string' &&
        reward.typeInfo.length > 0
      );
      if (distinct.length !== 17) {
        throw new Error(`SPECIAL_EMOTE_GACHA_EXPECTED_17_UNIQUE_REWARDS:${distinct.length}`);
      }
      pool = distinct.map(reward => ({ ...reward, chance: 100 / distinct.length }));
    }
  } else {
    pool = wheel.rewards.filter(reward =>
      reward && typeof reward.type === 'string' &&
      typeof reward.typeInfo === 'string'
    );
  }
  const luckyDefinitions = [
    SharedData.ShopDef?.LuckySpinWheel,
    ...(Array.isArray(SharedData.ShopDef?.LuckySpinWheels) ? SharedData.ShopDef.LuckySpinWheels : [])
  ].filter(Boolean);
  const luckyDefinition = luckyDefinitions.find(definition =>
    normalizeWheelName(definition?.Id) === currentWheelName ||
    normalizeWheelName(definition?.LuckySpinWheelPurchasableItem) === currentWheelName
  );
  const visualDropGroups = new Set((luckyDefinition?.SpinVisualDropsList || []).map(normalizeWheelName));
  if (visualDropGroups.size > 0) {
    pool = pool.filter(reward => visualDropGroups.has(normalizeWheelName(reward.dropGroup)));
  }
  if (dropGroup) {
    const g = normalizeWheelName(dropGroup);
    const byGroup = pool.filter(r => normalizeWheelName(r.dropGroup) === g);
    if (byGroup.length === 0) throw new Error(`WHEEL_DROP_GROUP_NOT_FOUND:${g}`);
    pool = byGroup;
  }
  if (pool.length === 0) throw new Error('NO_RENDERABLE_WHEEL_REWARDS');
  const weightedPool = pool.filter(r => Number.isFinite(Number(r.chance)) && Number(r.chance) > 0);
  const totalChance = weightedPool.reduce((acc, r) => acc + Number(r.chance), 0);
  const pick = () => {
    if (totalChance <= 0) return pool[Math.floor(Math.random() * pool.length)];
    let roll = Math.random() * totalChance;
    for (const r of weightedPool) { roll -= Number(r.chance); if (roll < 0) return r; }
    return weightedPool[weightedPool.length - 1];
  };
  const ownedActionEmotes = new Set(user.actionEmotes || []);
  for (const ownedId of [...ownedActionEmotes]) {
    const canonicalId = ACTION_EMOTE_ID_MAP.get(ownedId);
    if (canonicalId) ownedActionEmotes.add(canonicalId);
  }
  const owned = {
    SKIN: new Set(user.skins || []),
    EMOTE: new Set(user.emotes || []),
    ACTION_EMOTE: ownedActionEmotes,
    ANIMATION: new Set(user.animations || []),
    FOOTSTEPS: new Set(user.footsteps || [])
  };
  const arrayField = { ANIMATION: 'animations', FOOTSTEPS: 'footsteps' };
  const grantedBackendRewards = [];
  for (let i = 0; i < count; i++) {
    const won = pick();
    const type = String(won.type || '').toUpperCase();
    const typeInfo = won.typeInfo;
    const amount = Number(won.min) || 1;
    let duplicateCurrency = null;
    let duplicateCurrencyAmount = 0;
    if (type === 'EMOTE') {
      const actionEmoteId = ACTION_EMOTE_ID_MAP.get(typeInfo);
      const hadLegacyEmote = owned.EMOTE.has(typeInfo);
      const hadActionEmote = !actionEmoteId || owned.ACTION_EMOTE.has(actionEmoteId);
      let addedRepresentation = false;
      if (!hadLegacyEmote) {
        await database.addToUserArray({ stumbleId: user.stumbleId }, 'emotes', typeInfo);
        owned.EMOTE.add(typeInfo);
        addedRepresentation = true;
      }
      if (actionEmoteId && !hadActionEmote) {
        await database.addToUserArray({ stumbleId: user.stumbleId }, 'actionEmotes', actionEmoteId);
        owned.ACTION_EMOTE.add(actionEmoteId);
        addedRepresentation = true;
      }
      if (!addedRepresentation) {
        duplicateCurrency = 'dust';
        duplicateCurrencyAmount = duplicateDustAmount;
      }
    } else if (type === 'ACTION_EMOTE') {
      const actionEmoteId = ACTION_EMOTE_ID_MAP.get(typeInfo) || typeInfo;
      if (owned.ACTION_EMOTE.has(actionEmoteId)) {
        duplicateCurrency = 'dust';
        duplicateCurrencyAmount = duplicateDustAmount;
      }
      else {
        await database.addToUserArray({ stumbleId: user.stumbleId }, 'actionEmotes', actionEmoteId);
        owned.ACTION_EMOTE.add(actionEmoteId);
      }
    } else if (type === 'SKIN') {
      if (owned.SKIN.has(typeInfo)) { duplicateCurrency = 'dust'; duplicateCurrencyAmount = duplicateDustAmount; }
      else { await UserModel.addSkin(user.stumbleId, typeInfo); owned.SKIN.add(typeInfo); }
    } else if (arrayField[type]) {
      if (owned[type].has(typeInfo)) { duplicateCurrency = 'dust'; duplicateCurrencyAmount = duplicateDustAmount; }
      else { await database.addToUserArray({ stumbleId: user.stumbleId }, arrayField[type], typeInfo); owned[type].add(typeInfo); }
    } else if (type === 'CURRENCY') {
      await UserModel.addBalance(user.deviceId, typeInfo, amount);
    }
    if (duplicateCurrency && duplicateCurrencyAmount > 0) {
      await UserModel.addBalance(user.deviceId, duplicateCurrency, duplicateCurrencyAmount);
    }
    const backendReward = {
      Amount: amount,
      DuplicateCurrency: duplicateCurrency,
      DuplicateCurrencyAmount: duplicateCurrencyAmount,
      NestedRewards: [],
      Type: type,
      TypeInfo: typeInfo
    };
    const resolvedDropGroup = resolveRewardDropGroup(won);
    if (resolvedDropGroup) {
      backendReward.DropGroup = resolvedDropGroup;
      backendReward.DropDefID = resolvedDropGroup;
    }

    await database.collections.Users.updateOne(
      { stumbleId: user.stumbleId },
      { $push: { Rewards: backendReward } }
    );
    grantedBackendRewards.push(backendReward);
  }
  return grantedBackendRewards;
}

class EconomyController {
  static async purchase(req, res) {
    try {
      const { user } = req;
      const itemId = req.params.item;

      Console.log('Economy', `purchase start: user=${user.stumbleId} item=${itemId}`);

      const item = SharedData.PurchasableItems.find(i => i.Name === itemId);
      if (!item) {
        Console.error('Economy', `purchase item not found: ${itemId}`);
        return res.status(404).json({ error: 'ITEM_NOT_FOUND' });
      }

      const price = (item.prices && item.prices[0]) || (item.Prices && item.Prices[0]) || null;
      if (!price) {
        Console.error('Economy', `purchase invalid price for item=${itemId}`);
        return res.status(400).json({ error: 'INVALID_PRICE' });
      }

      const currency = price.currency || price.Currency;
      const amount = price.amount || price.Amount || 0;

      if (currency && currency !== 'iap') {
        const balance = UserModel.getBalanceAmount(user, currency);
        Console.log('Economy', `purchase price: currency=${currency} amount=${amount} balance=${balance}`);
        if (balance < amount) return res.status(402).json({ error: 'INSUFFICIENT_FUNDS' });
        await UserModel.removeBalance(user.deviceId, currency, amount);
      } else {
        Console.log('Economy', `purchase via IAP or free: currency=${currency} amount=${amount}`);
      }

      const rewards = [];
      const itemRewards = item.rewards || item.Rewards || [];
      for (const reward of itemRewards) {
        const type = (reward.type || reward.Type || '').toUpperCase();
        const typeInfo = reward.typeInfo || reward.CosmeticId || reward.CurrencyType || reward.CosmeticType || '';
        const rewardAmount = reward.amount || reward.Amount || reward.min || 1;

        if (type === 'CURRENCY') {
          await UserModel.addBalance(user.deviceId, typeInfo, rewardAmount);
          rewards.push({ type: 'CURRENCY', typeInfo, amount: rewardAmount });
        } else if (type === 'SKIN') {
          await UserModel.addSkin(user.stumbleId, typeInfo);
          rewards.push({ type: 'SKIN', typeInfo });
        } else if (type === 'ACTION_EMOTE') {
          await database.addToUserArray({ stumbleId: user.stumbleId }, 'actionEmotes', typeInfo);
          rewards.push({ type: 'ACTION_EMOTE', typeInfo });
        } else if (type === 'EMOTE') {
          await database.addToUserArray({ stumbleId: user.stumbleId }, 'emotes', typeInfo);
          rewards.push({ type: 'EMOTE', typeInfo });
        } else if (type === 'COSMETIC') {
          await UserModel.addSkin(user.stumbleId, typeInfo);
          rewards.push({ type: 'COSMETIC', typeInfo });
        }
      }
    
      const updatedUser = await UserModel.findByStumbleId(user.stumbleId);

      
      const featureFlagsWorking = [
        'age-request',
        'Consensus',
        'CustomParty',
        'EndOfMatchRewardedVideo',
        'GamePlayInGameNotifications',
        'HelpshiftConversation',
        'LocalNotifications',
        'MatchmakingFilter',
        'NewMatchmaking',
        'Pusher',
        'TournamentsX',
        'TournamentsXMeta',
        'QuantumSystemManagement',
        'RemoteLocalizations',
        'TransferAppleIdAuthorization'
      ];

      const response = {
        FeatureFlags: featureFlagsWorking,
        PhotonJwt: "",
        TermsOfServiceAccepted: true,
        Timestamp: new Date().toISOString(),
        User: updatedUser
      }
     
      Console.log('Economy', `purchase done: user=${user.stumbleId} rewards=${JSON.stringify(rewards)}`);
      res.json({ User: updatedUser });
    } catch (err) {
      Console.error('Economy', 'Purchase error:', err);
      res.status(500).json({ error: 'INTERNAL_SERVER_ERROR' });
    }
  }

  static async purchaseGasha(req, res) {
    try {
      const { user } = req;
      const { itemId } = req.params;
      const countParam = parseInt(req.params.count ?? req.query?.count, 10);
      const drawCount = isNaN(countParam) ? 1 : Math.min(10, Math.max(1, countParam));
      Console.log('Economy', `purchaseGasha start: user=${user.stumbleId} itemId=${itemId} count=${drawCount}`);
      const wheel = findGachaWheel(itemId);
      if (!wheel) {
        Console.warn('Economy', `purchaseGasha: roleta nao encontrada em PurchasableItems: ${itemId}`);
        return res.status(404).json({ error: 'GACHA_NOT_FOUND' });
      }

      const wheelDefinition = findGachaDefinitionForWheel(wheel);
      if (!wheelDefinition || !isGachaDefinitionSupported(wheelDefinition)) {
        Console.warn('Economy', `purchaseGasha: configuracao visual inconsistente para ${itemId}`);
        return res.status(503).json({ error: 'GACHA_VISUAL_CONFIG_MISMATCH' });
      }

      const rotationItemIds = wheelDefinition.RotationItemList.map(id => String(id));
      const rewardsMatchRotation = wheel.rewards.length === rotationItemIds.length &&
        wheel.rewards.every((reward, index) =>
          reward && typeof reward.type === 'string' &&
          typeof reward.typeInfo === 'string' &&
          reward.typeInfo === rotationItemIds[index]
        );
      if (!rewardsMatchRotation) {
        Console.warn('Economy', `purchaseGasha: RotationItemList e rewards nao correspondem para ${itemId}`);
        return res.status(503).json({ error: 'GACHA_REWARDS_UNAVAILABLE' });
      }

      const price = (wheel.prices && wheel.prices[0]) || (wheel.Prices && wheel.Prices[0]) || { amount: 0, currency: 'gems' };
      const FREE_CURRENCIES = new Set(['video_coins', 'video_coins_01', 'iap']);
      const priceCurrency = price.currency || price.Currency;
      const unitPrice = Math.max(0, Number(price.amount ?? price.Amount) || 0);
      if (priceCurrency && !FREE_CURRENCIES.has(String(priceCurrency).toLowerCase()) && unitPrice > 0) {
        const totalCost = unitPrice * drawCount;
        const bal = await UserModel.getBalanceAmount(user, priceCurrency);
        if (bal < totalCost) return res.status(402).json({ error: 'INSUFFICIENT_FUNDS' });
        await UserModel.removeBalance(user.deviceId, priceCurrency, totalCost);
      }

      await database.collections.Users.updateOne(
        { stumbleId: user.stumbleId },
        { $set: { Rewards: [] } }
      );

      const rewards = await grantWheelRewards(user, wheel, drawCount);

      const updatedUser = await UserModel.findByStumbleId(user.stumbleId);
      const battlePassEnd = updatedUser.battlePass?.secondsToEnd
        ? new Date(Date.now() + (updatedUser.battlePass.secondsToEnd * 1000))
        : new Date();

      const mapBalances = (balances = []) => balances.map(b => ({
        Amount: b.amount || 0,
        LastGiven: (b.lastGiven instanceof Date ? b.lastGiven.toISOString() : new Date(b.lastGiven || Date.now()).toISOString()),
        MaxAmount: b.maxAmount || 0,
        Name: b.name,
        SecondsPerUnit: b.secondsPerUnit || 0,
        SecondsSince: b.secondsSince || 0
      }));

      const settings = {
        FriendIsOnlinePush: true,
        InvitedToPartyPush: true,
        PartyInviteInGameToastNotification: true,
        PartyInviteToastNotification: true
      };

      const userPayload = {
        Age: updatedUser.age || 0,
        Animations: updatedUser.animations || [],
        AvailableNewsVersion: updatedUser.availableNewsVersion || 0,
        Balances: mapBalances(updatedUser.balances || []),
        BanReason: '',
        BattlePass: {
          FreePassRewards: updatedUser.battlePass?.freePassRewards || [],
          HasPurchased: !!updatedUser.battlePass?.hasPurchased,
          PassID: updatedUser.battlePass?.passID || 0,
          PassTokens: updatedUser.battlePass?.passTokens || 0,
          PremiumPassRewards: updatedUser.battlePass?.premiumPassRewards || [],
          SecondsToEnd: updatedUser.battlePass?.secondsToEnd || 0,
          endTime: battlePassEnd.toISOString()
        },
        Country: updatedUser.country || 'BR',
        Created: updatedUser.creationDate ? updatedUser.creationDate.toISOString() : new Date().toISOString(),
        Crowns: updatedUser.crowns || 0,
        DeviceId: updatedUser.deviceId,
        Emotes: updatedUser.emotes || [],
        ActionEmotes: updatedUser.actionEmotes || [],
        Experience: updatedUser.experience || 0,
        Footsteps: updatedUser.footsteps || [],
        FreePassRewards: updatedUser.freePassRewards || [],
        HasBattlePass: !!updatedUser.hasBattlePass,
        HiddenRating: updatedUser.hiddenRating || 0,
        Id: updatedUser.id || 0,
        Inventory: (updatedUser.inventory || []).map(i => ({ Amount: i.amount || 0, Item: i.item, ItemType: i.itemType })),
        IsBanned: !!updatedUser.isBanned,
        KidFriendlyMode: updatedUser.kidFriendlyMode || 0,
        LastLogin: updatedUser.lastLogin ? updatedUser.lastLogin.toISOString() : new Date().toISOString(),
        LastLuckySpin: updatedUser.lastLuckySpin ? updatedUser.lastLuckySpin.toISOString() : new Date(Date.now() - 86400000).toISOString(),
        LatestNewsIdBackend: updatedUser.latestNewsIdBackend || 0,
        MyOwnCode: updatedUser.MyOwnCode || '',
        NewsVersion: updatedUser.newsVersion || 0,
        PassTokens: updatedUser.passTokens || 0,
        PremiumPassRewards: updatedUser.premiumPassRewards || [],
        Region: updatedUser.region || 'SA',
        RewardID: 'deprecated',
        Rewards: updatedUser.Rewards || [],
        SecondsSinceCreated: updatedUser.secondsSinceCreated || 0,
        SelectedSkin: updatedUser.equippedCosmetics?.skin || 'SKIN1',
        Settings: settings,
        SkillRating: updatedUser.skillRating || 0,
        Skins: updatedUser.skins || [],
        StumbleId: updatedUser.stumbleId,
        Token: updatedUser.token,
        Username: updatedUser.username,
        Version: updatedUser.version || '0'
      };

      const featureFlagsWorking = [
        'age-request',
        'Consensus',
        'CustomParty',
        'EndOfMatchRewardedVideo',
        'GamePlayInGameNotifications',
        'HelpshiftConversation',
        'LocalNotifications',
        'MatchmakingFilter',
        'NewMatchmaking',
        'Pusher',
        'TournamentsX',
        'TournamentsXMeta',
        'QuantumSystemManagement',
        'RemoteLocalizations',
        'TransferAppleIdAuthorization'
      ];

      const response = {
        FeatureFlags: featureFlagsWorking,
        PhotonJwt: "",
        TermsOfServiceAccepted: true,
        Timestamp: new Date().toISOString(),
        User: userPayload
      };

      auditSpinRewards('gacha', wheelName(wheel), rewards, req);
      userPayload.Rewards = rewards;
      Console.log('Economy', `purchaseGasha done: user=${user.stumbleId} rewardsCount=${rewards.length} responseRewards=${JSON.stringify(rewards)}`);
      return res.status(200).json({ User: userPayload });
    } catch (err) {
      Console.error('Economy', 'Gasha error:', err);
      res.status(500).json({ error: 'INTERNAL_SERVER_ERROR' });
    }
  }

  static async purchaseLuckySpin(req, res) {
    try {
      const { user } = req;
      Console.log('Economy', `purchaseLuckySpin start: user=${user.stumbleId}`);
      const wheelHint = getLuckyWheelHint(req);
      const wheel = findLuckyWheel(wheelHint);
      if (!wheel) {
        Console.warn('Economy', `purchaseLuckySpin: roleta nao encontrada ou sem premio exibivel: ${wheelHint || '(default)'}`);
        return res.status(404).json({ error: 'LUCKY_SPIN_WHEEL_NOT_FOUND' });
      }

      const gems = await UserModel.getBalanceAmount(user, 'gems');
      if (gems < 50) return res.status(402).json({ error: 'NOT_ENOUGH_GEMS' });

      // Limpa somente depois de confirmar que a roleta e valida e que o usuario pode pagar.
      await database.collections.Users.updateOne({ stumbleId: user.stumbleId }, { $set: { Rewards: [] } });
      await UserModel.removeBalance(user.deviceId, 'gems', 50);

      const luckyGranted = await grantWheelRewards(user, wheel, 1);
      Console.log('Economy', `purchaseLuckySpin wheel=${wheelName(wheel)} reward=${JSON.stringify(luckyGranted)}`);

      const updatedUser = await UserModel.findByStumbleId(user.stumbleId);

      const battlePassEnd = updatedUser.battlePass?.secondsToEnd
        ? new Date(Date.now() + (updatedUser.battlePass.secondsToEnd * 1000))
        : new Date();

      const mapBalances = (balances = []) => balances.map(b => ({
        Amount: b.amount || 0,
        LastGiven: (b.lastGiven instanceof Date ? b.lastGiven.toISOString() : new Date(b.lastGiven || Date.now()).toISOString()),
        MaxAmount: b.maxAmount || 0,
        Name: b.name,
        SecondsPerUnit: b.secondsPerUnit || 0,
        SecondsSince: b.secondsSince || 0
      }));

      const settings = {
        FriendIsOnlinePush: true,
        InvitedToPartyPush: true,
        PartyInviteInGameToastNotification: true,
        PartyInviteToastNotification: true
      };

      const userPayload = {
        Age: updatedUser.age || 0,
        Animations: updatedUser.animations || [],
        AvailableNewsVersion: updatedUser.availableNewsVersion || 0,
        Balances: mapBalances(updatedUser.balances || []),
        BanReason: '',
        BattlePass: {
          FreePassRewards: updatedUser.battlePass?.freePassRewards || [],
          HasPurchased: !!updatedUser.battlePass?.hasPurchased,
          PassID: updatedUser.battlePass?.passID || 0,
          PassTokens: updatedUser.battlePass?.passTokens || 0,
          PremiumPassRewards: updatedUser.battlePass?.premiumPassRewards || [],
          SecondsToEnd: updatedUser.battlePass?.secondsToEnd || 0,
          endTime: battlePassEnd.toISOString()
        },
        Country: updatedUser.country || 'BR',
        Created: updatedUser.creationDate ? updatedUser.creationDate.toISOString() : new Date().toISOString(),
        Crowns: updatedUser.crowns || 0,
        DeviceId: updatedUser.deviceId,
        Emotes: updatedUser.emotes || [],
        ActionEmotes: updatedUser.actionEmotes || [],
        Experience: updatedUser.experience || 0,
        Footsteps: updatedUser.footsteps || [],
        FreePassRewards: updatedUser.freePassRewards || [],
        HasBattlePass: !!updatedUser.hasBattlePass,
        HiddenRating: updatedUser.hiddenRating || 0,
        Id: updatedUser.id || 0,
        Inventory: (updatedUser.inventory || []).map(i => ({ Amount: i.amount || 0, Item: i.item, ItemType: i.itemType })),
        IsBanned: !!updatedUser.isBanned,
        KidFriendlyMode: updatedUser.kidFriendlyMode || 0,
        LastLogin: updatedUser.lastLogin ? updatedUser.lastLogin.toISOString() : new Date().toISOString(),
        LastLuckySpin: updatedUser.lastLuckySpin ? updatedUser.lastLuckySpin.toISOString() : new Date().toISOString(),
        LatestNewsIdBackend: updatedUser.latestNewsIdBackend || 0,
        MyOwnCode: updatedUser.MyOwnCode || '',
        NewsVersion: updatedUser.newsVersion || 0,
        PassTokens: updatedUser.passTokens || 0,
        PremiumPassRewards: updatedUser.premiumPassRewards || [],
        Region: updatedUser.region || 'SA',
        RewardID: 'deprecated',
        Rewards: updatedUser.Rewards || [],
        SecondsSinceCreated: updatedUser.secondsSinceCreated || 0,
        SelectedSkin: updatedUser.equippedCosmetics?.skin || 'SKIN1',
        Settings: settings,
        SkillRating: updatedUser.skillRating || 0,
        Skins: updatedUser.skins || [],
        StumbleId: updatedUser.stumbleId,
        Token: updatedUser.token,
        Username: updatedUser.username,
        Version: updatedUser.version || '0'
      };

      const response = {
        FeatureFlags: updatedUser.featureFlags || [],
        PhotonJwt: "",
        TermsOfServiceAccepted: true,
        Timestamp: new Date().toISOString(),
        User: userPayload
      };

      userPayload.Rewards = luckyGranted;
      Console.log('Economy', `purchaseLuckySpin done: user=${user.stumbleId} wheel=${wheelName(wheel)}`);
      return res.status(200).json({ User: userPayload });
    } catch (err) {
      Console.error('Economy', 'LuckySpin error:', err);
      res.status(500).json({ error: 'INTERNAL_SERVER_ERROR' });
    }
  }

  static async purchaseLuckySpinWheel(req, res) {
    try {
      const { user } = req;
      Console.log('Economy', `purchaseLuckySpinWheel start: user=${user.stumbleId}`);

      const now = new Date();
      const wheelHint = getLuckyWheelHint(req);
      Console.log('Economy', `purchaseLuckySpinWheel body=${JSON.stringify(req.body || {})} query=${JSON.stringify(req.query || {})}`);
      const wheel = findLuckyWheel(wheelHint);
      if (!wheel) {
        Console.warn('Economy', `purchaseLuckySpinWheel: roleta nao encontrada ou sem premio exibivel: ${wheelHint || '(default)'}`);
        return res.status(404).json({ error: 'LUCKY_SPIN_WHEEL_NOT_FOUND' });
      }
      await database.collections.Users.updateOne({ stumbleId: user.stumbleId }, { $set: { Rewards: [] } });
      const luckyRewards = await grantWheelRewards(user, wheel, 1);
      Console.log('Economy', `purchaseLuckySpinWheel wheel=${wheelName(wheel)} rewards=${JSON.stringify(luckyRewards)}`);
      await database.collections.Users.updateOne(
        { stumbleId: user.stumbleId },
        { $set: { lastLuckySpin: now } }
      );

      const updatedUser = await UserModel.findByStumbleId(user.stumbleId);

      const mapBalances = (balances = []) => balances.map(b => ({
        Amount: b.amount || 0,
        LastGiven: (b.lastGiven instanceof Date ? b.lastGiven.toISOString() : new Date(b.lastGiven || Date.now()).toISOString()),
        MaxAmount: b.maxAmount || 0,
        Name: b.name,
        SecondsPerUnit: b.secondsPerUnit || 0,
        SecondsSince: b.secondsSince || 0
      }));

      const settings = {
        FriendIsOnlinePush: true,
        InvitedToPartyPush: true,
        PartyInviteInGameToastNotification: true,
        PartyInviteToastNotification: true
      };

      const battlePassEnd = updatedUser.battlePass?.secondsToEnd
        ? new Date(Date.now() + (updatedUser.battlePass.secondsToEnd * 1000))
        : new Date();

      const userPayload = {
        Age: updatedUser.age || 0,
        Animations: updatedUser.animations || [],
        AvailableNewsVersion: updatedUser.availableNewsVersion || 0,
        Balances: mapBalances(updatedUser.balances || []),
        BanReason: '',
        BattlePass: {
          FreePassRewards: updatedUser.battlePass?.freePassRewards || [],
          HasPurchased: !!updatedUser.battlePass?.hasPurchased,
          PassID: updatedUser.battlePass?.passID || 0,
          PassTokens: updatedUser.battlePass?.passTokens || 0,
          PremiumPassRewards: updatedUser.battlePass?.premiumPassRewards || [],
          SecondsToEnd: updatedUser.battlePass?.secondsToEnd || 0,
          endTime: battlePassEnd.toISOString()
        },
        Country: updatedUser.country || 'BR',
        Created: updatedUser.creationDate ? updatedUser.creationDate.toISOString() : new Date().toISOString(),
        Crowns: updatedUser.crowns || 0,
        DeviceId: updatedUser.deviceId,
        Emotes: updatedUser.emotes || [],
        ActionEmotes: updatedUser.actionEmotes || [],
        Experience: updatedUser.experience || 0,
        Footsteps: updatedUser.footsteps || [],
        FreePassRewards: updatedUser.freePassRewards || [],
        HasBattlePass: !!updatedUser.hasBattlePass,
        HiddenRating: updatedUser.hiddenRating || 0,
        Id: updatedUser.id || 0,
        Inventory: (updatedUser.inventory || []).map(i => ({ Amount: i.amount || 0, Item: i.item, ItemType: i.itemType })),
        IsBanned: !!updatedUser.isBanned,
        KidFriendlyMode: updatedUser.kidFriendlyMode || 0,
        LastLogin: updatedUser.lastLogin ? updatedUser.lastLogin.toISOString() : new Date().toISOString(),
        LastLuckySpin: updatedUser.lastLuckySpin ? updatedUser.lastLuckySpin.toISOString() : now.toISOString(),
        LatestNewsIdBackend: updatedUser.latestNewsIdBackend || 0,
        MyOwnCode: updatedUser.MyOwnCode || '',
        NewsVersion: updatedUser.newsVersion || 0,
        PassTokens: updatedUser.passTokens || 0,
        PremiumPassRewards: updatedUser.premiumPassRewards || [],
        Region: updatedUser.region || 'SA',
        RewardID: 'deprecated',
        Rewards: updatedUser.Rewards || [],

        SecondsSinceCreated: updatedUser.secondsSinceCreated || 0,
        SelectedSkin: updatedUser.equippedCosmetics?.skin || 'SKIN1',
        Settings: settings,
        SkillRating: updatedUser.skillRating || 0,
        Skins: updatedUser.skins || [],
        StumbleId: updatedUser.stumbleId,
        Token: updatedUser.token,
        Username: updatedUser.username,
        Version: updatedUser.version || '0'
      };

      
      auditSpinRewards('luckywheel', wheelName(wheel), luckyRewards, req);
      userPayload.Rewards = luckyRewards;
      Console.log('Economy', `purchaseLuckySpinWheel done: user=${user.stumbleId}`);
      return res.status(200).json({ User: userPayload });
    } catch (err) {
      Console.error('Economy', 'LuckySpinWheel error:', err);
      res.status(500).json({ error: 'INTERNAL_SERVER_ERROR' });
    }
  }

  static async purchaseDrop(req, res) {
    try {
      const { user } = req;
      const { itemId, count } = req.params;
      Console.log('Economy', `purchaseDrop start: user=${user.stumbleId} rarity=${itemId} count=${count}`);
      // Limpa recompensas antigas: o cliente le User.Rewards inteiro e quebra (index out of range) se vier historico acumulado
      await database.collections.Users.updateOne({ stumbleId: user.stumbleId }, { $set: { Rewards: [] } });

      const photonJwt = "";

      const totalCount = Math.min(10, Math.max(1, parseInt(count || '1', 10) || 1));
      const rarity = String(itemId || '').trim().toUpperCase();
      const skinDrop = (SharedData.GeneralSettings?.SkinDrops || []).find(drop =>
        String(drop?.Rarity || '').trim().toUpperCase() === rarity ||
        String(drop?.Name || '').trim().toUpperCase() === rarity
      );
      let picks = [];
      let responseRewards = [];
      let auditPurchaseId = rarity;

      if (skinDrop) {
        auditPurchaseId = String(skinDrop.Name || rarity);
        const skinPool = (SharedData.Skins_v4 || []).filter(skin =>
          skin && String(skin.Rarity || '').toUpperCase() === String(skinDrop.Rarity || rarity).toUpperCase() &&
          typeof skin.SkinID === 'string' && skin.SkinID.length > 0 &&
          !skin.NoGacha && !skin.Hidden && !skin.IsFallback && !UNSUPPORTED_REWARDS.has(skin.SkinID)
        );
        if (skinPool.length === 0) {
          return res.status(503).json({ error: 'SKIN_DROP_UNAVAILABLE', rarity });
        }
        // Roleta COMUM tambem pode dar skins INCOMUNS (chance configuravel por .env: COMMON_WHEEL_UNCOMMON_CHANCE, padrao 25%)
        let bonusPool = [];
        let bonusChance = 0;
        if (rarity === 'COMMON') {
          const envChance = Number(process.env.COMMON_WHEEL_UNCOMMON_CHANCE);
          bonusChance = Number.isFinite(envChance) ? Math.min(1, Math.max(0, envChance / 100)) : 0.25;
          bonusPool = (SharedData.Skins_v4 || []).filter(skin =>
            skin && String(skin.Rarity || '').toUpperCase() === 'UNCOMMON' &&
            typeof skin.SkinID === 'string' && skin.SkinID.length > 0 &&
            !skin.NoGacha && !skin.Hidden && !skin.IsFallback && !UNSUPPORTED_REWARDS.has(skin.SkinID)
          );
        }
        const costEach = Math.max(0, Math.floor(Number(skinDrop.Cost) || 0));
        const totalCost = costEach * totalCount;
        const balance = await UserModel.getBalanceAmount(user, 'gems');
        if (balance < totalCost) {
          return res.status(402).json({ error: 'INSUFFICIENT_FUNDS', currency: 'gems', required: totalCost, balance });
        }
        if (totalCost > 0) await UserModel.removeBalance(user.deviceId, 'gems', totalCost);

        const tierChances = new Map((SharedData.GeneralSettings?.SkinChances || []).map(entry =>
          [Number(entry.Tier), Math.max(0, Number(entry.Chance) || 0)]
        ));
        const ownedSkins = new Set(user.skins || []);
        const pickSkin = candidates => {
          const weighted = candidates.map(skin => ({ skin, weight: tierChances.get(Number(skin.Tier)) || 0 }));
          const totalWeight = weighted.reduce((sum, entry) => sum + entry.weight, 0);
          if (totalWeight <= 0) return candidates[Math.floor(Math.random() * candidates.length)];
          let roll = Math.random() * totalWeight;
          for (const entry of weighted) {
            roll -= entry.weight;
            if (roll < 0) return entry.skin;
          }
          return weighted[weighted.length - 1].skin;
        };

        for (let i = 0; i < totalCount; i++) {
          const activePool = (bonusPool.length > 0 && Math.random() < bonusChance) ? bonusPool : skinPool;
          const unowned = activePool.filter(skin => !ownedSkins.has(skin.SkinID));
          const selectedSkin = pickSkin(unowned.length > 0 ? unowned : activePool);
          const isDuplicate = ownedSkins.has(selectedSkin.SkinID);
          const duplicateCurrency = isDuplicate ? 'dust' : null;
          const duplicateCurrencyAmount = isDuplicate ? 5 : 0;
          if (isDuplicate) {
            await UserModel.addBalance(user.deviceId, 'dust', duplicateCurrencyAmount);
          } else {
            await UserModel.addSkin(user.stumbleId, selectedSkin.SkinID);
            ownedSkins.add(selectedSkin.SkinID);
          }
          const dropGroup = resolveSkinDropGroup(selectedSkin, skinDrop.Name || rarity);
          const reward = {
            Amount: 1,
            DuplicateCurrency: duplicateCurrency,
            DuplicateCurrencyAmount: duplicateCurrencyAmount,
            DropGroup: dropGroup,
            DropDefID: dropGroup,
            NestedRewards: [],
            Type: 'SKIN',
            TypeInfo: selectedSkin.SkinID
          };
          responseRewards.push(reward);
          await database.collections.Users.updateOne(
            { stumbleId: user.stumbleId },
            { $push: { Rewards: reward } }
          );
          picks.push({ type: 'SKIN', typeInfo: selectedSkin.SkinID, amount: 1, dropGroup });
        }
        Console.log('Economy', `purchaseDrop SkinDrops rarity=${rarity} cost=${totalCost} picks=${JSON.stringify(picks)}`);
      } else {
        const query = req.query || {};
        const body = req.body || {};
        const header = req.headers || {};
        const wheelHint = [
          req.params.wheelId, req.params.gachaId, req.params.purchasableItem,
          query.wheelId, query.WheelId, query.wheel_id, query.gachaId, query.GachaId, query.gacha_id,
          query.purchasableItem, query.PurchasableItem, query.purchasable_item, query.gacha, query.wheel,
          body.wheelId, body.WheelId, body.wheel_id, body.gachaId, body.GachaId, body.gacha_id,
          body.purchasableItem, body.PurchasableItem, body.purchasable_item, body.gacha, body.wheel,
          header['x-wheel-id'], header['x-gacha-id'], header['x-purchasable-item'], header['wheel-id'], header['gacha-id']
        ].find(value => typeof value === 'string' && value.trim().length > 0) || null;
        const hintedWheel = wheelHint ? (findWheel(wheelHint) || findLuckyWheel(wheelHint)) : null;
        if (wheelHint && !hintedWheel) {
          return res.status(404).json({ error: 'GACHA_WHEEL_NOT_FOUND', wheelId: String(wheelHint) });
        }
        const itemWheel = findWheel(itemId);
        let dropWheel = hintedWheel || itemWheel;
        let dropGroup = hintedWheel ? itemId : (itemWheel ? null : itemId);

        // Compatibilidade: grupo sem wheelId só é aceito se pertencer comprovadamente à Lucky Spin padrão.
        if (!dropWheel && !wheelHint) {
          const defaultLuckyWheel = findLuckyWheel('');
          const requestedGroup = String(itemId || '').toLowerCase();
          const isLuckyGroup = Array.isArray(defaultLuckyWheel?.rewards) && defaultLuckyWheel.rewards.some(reward =>
            String(reward?.dropGroup || '').toLowerCase() === requestedGroup
          );
          if (isLuckyGroup) dropWheel = defaultLuckyWheel;
        }
        if (!dropWheel) {
          Console.warn('Economy', `purchaseDrop unresolved wheel: itemId=${String(itemId || '')} wheelHint=${String(wheelHint || '')}`);
          return res.status(400).json({
            error: 'GACHA_WHEEL_REQUIRED',
            message: 'A roleta nao foi identificada; use o ID completo do Gacha ou envie wheelId/gachaId.',
            receivedItemId: String(itemId || ''),
            receivedWheelHint: wheelHint ? String(wheelHint) : null
          });
        }
        if (itemWheel && !hintedWheel) dropGroup = null;
        picks = await grantWheelRewards(user, dropWheel, totalCount, dropGroup);
        responseRewards = picks;
        auditPurchaseId = wheelName(dropWheel);
        Console.log('Economy', `purchaseDrop wheel=${wheelName(dropWheel)} picks=${JSON.stringify(picks)}`);
      }

      const updatedUser = await UserModel.findByStumbleId(user.stumbleId);

      const battlePassEnd = updatedUser.battlePass?.secondsToEnd
        ? new Date(Date.now() + (updatedUser.battlePass.secondsToEnd * 1000))
        : new Date();

      const mapBalances = (balances = []) => balances.map(b => ({
        Amount: b.amount || 0,
        LastGiven: (b.lastGiven instanceof Date ? b.lastGiven.toISOString() : new Date(b.lastGiven || Date.now()).toISOString()),
        MaxAmount: b.maxAmount || 0,
        Name: b.name,
        SecondsPerUnit: b.secondsPerUnit || 0,
        SecondsSince: b.secondsSince || 0
      }));

      const settings = {
        FriendIsOnlinePush: true,
        InvitedToPartyPush: true,
        PartyInviteInGameToastNotification: true,
        PartyInviteToastNotification: true
      };

      const userPayload = {
        Age: updatedUser.age || 0,
        Animations: updatedUser.animations || [],
        AvailableNewsVersion: updatedUser.availableNewsVersion || 0,
        Balances: mapBalances(updatedUser.balances || []),
        BanReason: '',
        BattlePass: {
          FreePassRewards: updatedUser.battlePass?.freePassRewards || [],
          HasPurchased: !!updatedUser.battlePass?.hasPurchased,
          PassID: updatedUser.battlePass?.passID || 0,
          PassTokens: updatedUser.battlePass?.passTokens || 0,
          PremiumPassRewards: updatedUser.battlePass?.premiumPassRewards || [],
          SecondsToEnd: updatedUser.battlePass?.secondsToEnd || 0,
          endTime: battlePassEnd.toISOString()
        },
        Country: updatedUser.country || 'BR',
        Created: updatedUser.creationDate ? updatedUser.creationDate.toISOString() : new Date().toISOString(),
        Crowns: updatedUser.crowns || 0,
        DeviceId: updatedUser.deviceId,
        Emotes: updatedUser.emotes || [],
        ActionEmotes: updatedUser.actionEmotes || [],
        Experience: updatedUser.experience || 0,
        Footsteps: updatedUser.footsteps || [],
        FreePassRewards: updatedUser.freePassRewards || [],
        HasBattlePass: !!updatedUser.hasBattlePass,
        HiddenRating: updatedUser.hiddenRating || 0,
        Id: updatedUser.id || 0,
        Inventory: (updatedUser.inventory || []).map(i => ({ Amount: i.amount || 0, Item: i.item, ItemType: i.itemType })),
        IsBanned: !!updatedUser.isBanned,
        KidFriendlyMode: updatedUser.kidFriendlyMode || 0,
        LastLogin: updatedUser.lastLogin ? updatedUser.lastLogin.toISOString() : new Date().toISOString(),
        LastLuckySpin: updatedUser.lastLuckySpin ? updatedUser.lastLuckySpin.toISOString() : new Date(Date.now() - 86400000).toISOString(),
        LatestNewsIdBackend: updatedUser.latestNewsIdBackend || 0,
        MyOwnCode: updatedUser.MyOwnCode || '',
        NewsVersion: updatedUser.newsVersion || 0,
        PassTokens: updatedUser.passTokens || 0,
        PremiumPassRewards: updatedUser.premiumPassRewards || [],
        Region: updatedUser.region || 'SA',
        RewardID: 'deprecated',
        Rewards: updatedUser.Rewards || [],
        SecondsSinceCreated: updatedUser.secondsSinceCreated || 0,
        SelectedSkin: updatedUser.equippedCosmetics?.skin || 'SKIN1',
        Settings: settings,
        SkillRating: updatedUser.skillRating || 0,
        Skins: updatedUser.skins || [],
        StumbleId: updatedUser.stumbleId,
        Token: updatedUser.token,
        Username: updatedUser.username,
        Version: updatedUser.version || '0'
      };

      const featureFlagsWorking = [
        'age-request',
        'Consensus',
        'CustomParty',
        'EndOfMatchRewardedVideo',
        'GamePlayInGameNotifications',
        'HelpshiftConversation',
        'LocalNotifications',
        'MatchmakingFilter',
        'NewMatchmaking',
        'Pusher',
        'TournamentsX',
        'TournamentsXMeta',
        'QuantumSystemManagement',
        'RemoteLocalizations',
        'TransferAppleIdAuthorization'
      ];

      const response = {
        FeatureFlags: featureFlagsWorking,
        PhotonJwt: photonJwt,
        TermsOfServiceAccepted: true,
        Timestamp: new Date().toISOString(),
        User: userPayload
      };

      userPayload.Rewards = responseRewards;
      auditSpinRewards('drop', auditPurchaseId, responseRewards, req);
      Console.log('Economy', `purchaseDrop done: user=${user.stumbleId} picks=${picks.length} responseRewards=${JSON.stringify(responseRewards)}`);
      const wantsCompression = String(req.headers['use_response_compression'] || '').toLowerCase() === 'true' && String(req.headers['accept-encoding'] || '').includes('gzip');
      if (wantsCompression) {
        const buf = zlib.gzipSync(Buffer.from(JSON.stringify({ User: userPayload })));
        res.set('Content-Encoding', 'gzip');
        res.set('Content-Type', 'application/json');
        return res.status(200).send(buf);
      }
      return res.status(200).json({ User: userPayload });
    } catch (err) {
      Console.error('Economy', 'PurchaseDrop error:', err);
      res.status(500).json({ error: 'INTERNAL_SERVER_ERROR' });
    }
  }

  static async giveCurrency(req, res) {
    try {
      const { currencyType, amount } = req.params;
      const { user } = req;
      Console.log('Economy', `giveCurrency start: user=${user.stumbleId} type=${currencyType} amount=${amount}`);

      const currencyMap = {
        Gems: 'gems',
        Gold: 'coins',
        Dust: 'dust',
        FreeSpins: 'default_free_spins',
        AdSpins: 'default_free_ad_spins'
      };

      const resolvedCurrency = currencyMap[currencyType] || currencyType;
      const userBalanceNames = (user.balances || []).map(b => b.name);
      const isKnownCurrency = userBalanceNames.includes(resolvedCurrency);
      if (!isKnownCurrency) {
        return res.status(400).json({ error: 'INVALID_CURRENCY' });
      }

      const parsedAmount = parseInt(amount);
      if (isNaN(parsedAmount)) {
        return res.status(400).json({ error: 'INVALID_AMOUNT' });
      }

      await UserModel.addBalance(user.deviceId, resolvedCurrency, parsedAmount);
      const updatedUser = await UserModel.findByStumbleId(user.stumbleId);

      Console.log('Economy', `giveCurrency done: user=${user.stumbleId} type=${resolvedCurrency} amount=${parsedAmount}`);
      res.json({
        success: true,
        user: updatedUser,
        currencyAdded: { type: resolvedCurrency, amount: parsedAmount }
      });
    } catch (err) {
      Console.error('Economy', 'GiveCurrency error:', err);
      res.status(500).json({ error: 'INTERNAL_SERVER_ERROR' });
    }
  }
}


class AnalyticsController {
  static async analytic(req, res) {
    try {
      const { user } = req;
      const { type, message } = req.body;

      if (!type || !message) {
        return res.status(400).json({ message: 'Type and message are required' });
      }

      await database.collections.Analytics.insertOne({
        DeviceId: user.deviceId,
        type,
        message,
        timestamp: new Date()
      });
      Console.log("Analytics", `Received analytic from user ${user.username}: [${type}] ${message}`);
      res.status(200).json("OK");
    } catch (err) {
      Console.error("Analytics", "Error:", err);
      res.status(500).json("Error");
    }
  }
}

class FriendsController {
  static async add(req, res) {
    try {
      const { UserId } = req.body;
      const { user } = req;

      if (!UserId) return res.status(400).json({ message: 'UserId is required' });

      const friend = await UserModel.findById(UserId);
      if (!friend) return res.status(404).json({ message: 'User not found' });

      if (user.friends.includes(friend.stumbleId)) {
        return res.status(409).json({ message: 'Already friends' });
      }

      await database.collections.Users.updateOne(
        { stumbleId: user.stumbleId },
        { $addToSet: { friends: friend.stumbleId } }
      );

      await database.collections.Users.updateOne(
        { stumbleId: friend.stumbleId },
        { $addToSet: { friends: user.stumbleId } }
      );

      const updatedUser = await UserModel.findByStumbleId(user.stumbleId);
      return res.status(200).json(updatedUser.userProfile);
    } catch (err) {
      console.error('Friends Add error:', err);
      return res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async request(req, res) {
    try {
      const { UserId } = req.body;
      const { user } = req;

      if (!UserId) return res.status(400).json({ message: 'UserId is required' });

      const toUser = await UserModel.findById(UserId);
      if (!toUser) return res.status(404).json({ message: 'User not found' });

      if (user.sentFriendRequests.includes(toUser.stumbleId)) {
        return res.status(409).json({ message: 'Request already sent' });
      }

      await database.collections.Users.updateOne(
        { stumbleId: user.stumbleId },
        { $addToSet: { sentFriendRequests: toUser.stumbleId } }
      );

      await database.collections.Users.updateOne(
        { stumbleId: toUser.stumbleId },
        { $addToSet: { receivedFriendRequests: user.stumbleId } }
      );

      const updatedUser = await UserModel.findByStumbleId(user.stumbleId);
      return res.status(200).json(updatedUser.userProfile);
    } catch (err) {
      console.error('Friends Request error:', err);
      return res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async accept(req, res) {
    try {
      const { UserId } = req.body;
      const { user } = req;

      if (!UserId) return res.status(400).json({ message: 'UserId is required' });

      const fromUser = await UserModel.findById(UserId);
      if (!fromUser) return res.status(404).json({ message: 'User not found' });

      if (!user.receivedFriendRequests.includes(fromUser.stumbleId)) {
        return res.status(404).json({ message: 'No friend request found' });
      }

      await database.collections.Users.updateOne(
        { stumbleId: user.stumbleId },
        {
          $pull: { receivedFriendRequests: fromUser.stumbleId },
          $addToSet: { friends: fromUser.stumbleId }
        }
      );

      await database.collections.Users.updateOne(
        { stumbleId: fromUser.stumbleId },
        {
          $pull: { sentFriendRequests: user.stumbleId },
          $addToSet: { friends: user.stumbleId }
        }
      );

      const updatedUser = await UserModel.findByStumbleId(user.stumbleId);
      return res.status(200).json(updatedUser.userProfile);
    } catch (err) {
      console.error('Friends Accept error:', err);
      return res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async reject(req, res) {
    try {
      const { UserId } = req.body;
      const { user } = req;

      if (!UserId) return res.status(400).json({ message: 'UserId is required' });

      const fromUser = await UserModel.findById(UserId);
      if (!fromUser) return res.status(404).json({ message: 'User not found' });

      if (!user.receivedFriendRequests.includes(fromUser.stumbleId)) {
        return res.status(404).json({ message: 'No friend request found' });
      }

      await database.collections.Users.updateOne(
        { stumbleId: user.stumbleId },
        { $pull: { receivedFriendRequests: fromUser.stumbleId } }
      );

      await database.collections.Users.updateOne(
        { stumbleId: fromUser.stumbleId },
        { $pull: { sentFriendRequests: user.stumbleId } }
      );

      const updatedUser = await UserModel.findByStumbleId(user.stumbleId);
      return res.status(200).json(updatedUser.userProfile);
    } catch (err) {
      console.error('Friends Reject error:', err);
      return res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async cancel(req, res) {
    try {
      const { UserId } = req.body;
      const { user } = req;

      if (!UserId) return res.status(400).json({ message: 'UserId is required' });

      const toUser = await UserModel.findById(UserId);
      if (!toUser) return res.status(404).json({ message: 'User not found' });

      if (!user.sentFriendRequests.includes(toUser.stumbleId)) {
        return res.status(404).json({ message: 'No friend request found' });
      }

      await database.collections.Users.updateOne(
        { stumbleId: user.stumbleId },
        { $pull: { sentFriendRequests: toUser.stumbleId } }
      );

      await database.collections.Users.updateOne(
        { stumbleId: toUser.stumbleId },
        { $pull: { receivedFriendRequests: user.stumbleId } }
      );

      const updatedUser = await UserModel.findByStumbleId(user.stumbleId);
      return res.status(200).json(updatedUser.userProfile);
    } catch (err) {
      console.error('Friends Cancel error:', err);
      return res.status(500).json({ message: 'Internal server error' });
    }
  }

static async list(req, res) {
    try {
      const { user } = req;
      const ONLINE_THRESHOLD = 15 * 60 * 1000; // 15 minutos
      const now = new Date();

      const friends = await database.collections.Users.find({
        stumbleId: { $in: user.friends || [] }
      }).project({
        userProfile: 1,
        lastLogin: 1
      }).toArray();

      const friendsWithOnlineStatus = friends.map(f => {
        const lastLogin = f.lastLogin ? new Date(f.lastLogin) : null;
        const isOnline = lastLogin && (now - lastLogin) < ONLINE_THRESHOLD;
        
        return {
          ...f.userProfile,
          isOnline: isOnline
        };
      });

      return res.status(200).json({friends: friendsWithOnlineStatus});
    } catch (err) {
      console.error('Friends List error:', err);
      return res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async pending(req, res) {
    try {
      const { user } = req;

      const pendingUsers = await database.collections.Users.find({
        stumbleId: { $in: user.receivedFriendRequests || [] }
      }).project({
        userProfile: 1
      }).toArray();

      return res.status(200).json(pendingUsers.map(u => u.userProfile));
    } catch (err) {
      Console.error('Friends', 'Friends Pending error:', err);
      return res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async remove(req, res) {
    try {
      const { UserId } = req.params;
      const { user } = req;

      if (!UserId) return res.status(400).json({ message: 'UserId is required' });

      const friend = await UserModel.findById(UserId);
      if (!friend) return res.status(404).json({ message: 'User not found' });

      if (!user.friends.includes(friend.stumbleId)) {
        return res.status(404).json({ message: 'Not friends' });
      }

      await database.collections.Users.updateOne(
        { stumbleId: user.stumbleId },
        { $pull: { friends: friend.stumbleId } }
      );

      await database.collections.Users.updateOne(
        { stumbleId: friend.stumbleId },
        { $pull: { friends: user.stumbleId } }
      );

      const updatedUser = await UserModel.findByStumbleId(user.stumbleId);
      return res.status(200).json(updatedUser.userProfile);
    } catch (err) {
      Console.error('Friends', 'Friends Remove error:', err);
      return res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async search(req, res) {
    try {
      const { UserName } = req.body;

      if (!UserName || UserName.length < 3) {
        Console.log("Friends", `Invalid UserName: ${UserName}`);
        return res.status(400).json({ message: 'UserName must be at least 3 characters' });
      }

      const user = await database.collections.Users.findOne(
        { username: { $regex: UserName, $options: 'i' } },
        { projection: { userProfile: 1 } }
      );

      if (!user) {
        Console.log("Friends", `User not found: ${UserName}`);
        return res.status(404).json({ message: 'User not found' });
      }

      return res.status(200).json(user.userProfile);
    } catch (err) {
      Console.error('Friends', 'Friends Search error:', err);
      return res.status(500).json({ message: 'Internal server error' });
    }
  }
}

class NewsController {

  // GET /news
  static async GetNews(req, res) {
    try {
      const newsList = await database.collections.News
        .find()
        .sort({ timestamp: -1 })
        .toArray();

      const news = newsList.map(news => {
        const ts = news.timestamp;
        const isMs = ts > 9999999999;
        const date = new Date(isMs ? ts : ts * 1000);

        return {
          Header: news.header,
          Message: news.message,
          Date: date.toLocaleString('en-US', {
            timeZone: 'UTC',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit'
          })
        };
      });

      res.json(news);
    } catch (err) {
      console.error('News Get error:', err);
      res.status(500).json({ message: 'Error fetching news' });
    }
  }

  // POST /news
  static async CreateNews(req, res) {
    try {
      const { header, message } = req.body;

      if (!header || !message) {
        return res.status(400).json({ message: "Header and message required" });
      }

      const news = {
        header,
        message,
        timestamp: Date.now()
      };

      await database.collections.News.insertOne(news);

      res.json({ success: true, news });
    } catch (err) {
      console.error('News Create error:', err);
      res.status(500).json({ message: 'Error creating news' });
    }
  }

}

module.exports = NewsController;

class MissionsController {
  static async getMissions(req, res) {
    try {
      const { user } = req;

      const missions = SharedData.MissionObjectives.map(mission => ({
        missionId: mission.Id,
        missionActive: true,
        rewardsClaimed: false,
        requirementProgressions: mission.Requirements.map(req => ({
          requirementId: req.Id,
          completed: Math.random() > 0.5,
          current: Math.floor(Math.random() * req.Target),
          target: req.Target
        }))
      }));

      res.json({
        missionObjectiveProgressionUpdated: {
          missionObjectiveId: "daily",
          currentPoints: Math.floor(Math.random() * 100),
          milestoneProgressions: SharedData.MissionObjectives
            .find(m => m.Id === "daily")?.Milestones.map(milestone => ({
              milestoneId: milestone.MilestoneId,
              claimed: false
            })) || []
        },
        missionsProgressionsUpdated: missions
      });
    } catch (err) {
      console.error('Missions', 'Get error:', err);
      res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async claimMissionReward(req, res) {
    try {
      const { user } = req;
      const { missionId } = req.params;

      const mission = SharedData.MissionObjectives
        .flatMap(m => m.Requirements.map(r => ({ ...r, missionId: m.Id })))
        .find(m => m.missionId === missionId);

      if (!mission) {
        return res.status(404).json({ message: 'Mission not found' });
      }

      const rewards = mission.Rewards || [];
      for (const reward of rewards) {
        if (reward.type === 'CURRENCY') {
          await UserModel.addBalance(user.deviceId, reward.typeInfo, reward.amount);
        }
      }

      const updatedUser = await UserModel.findByDeviceId(user.deviceId);
      res.json({
        User: updatedUser,
        Rewards: rewards,
        message: 'Rewards claimed successfully'
      });
    } catch (err) {
      console.error('Missions', 'Claim error:', err);
      res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async claimMilestoneReward(req, res) {
    try {
      const { user } = req;
      const { objectiveId, milestoneId } = req.params;

      const objective = SharedData.MissionObjectives.find(m => m.Id === objectiveId);
      if (!objective) {
        return res.status(404).json({ message: 'Objective not found' });
      }

      const milestone = objective.Milestones.find(m => m.MilestoneId === milestoneId);
      if (!milestone) {
        return res.status(404).json({ message: 'Milestone not found' });
      }

      const rewards = milestone.Rewards || [];
      for (const reward of rewards) {
        if (reward.type === 'CURRENCY') {
          await UserModel.addBalance(user.deviceId, reward.typeInfo, reward.amount);
        }
      }

      const updatedUser = await UserModel.findByDeviceId(user.deviceId);
      res.json({
        User: updatedUser,
        Rewards: rewards,
        message: 'Milestone rewards claimed successfully'
      });
    } catch (err) {
      console.error('Missions', 'Claim milestone error:', err);
      res.status(500).json({ message: 'Internal server error' });
    }
  }
}

class TournamentXController {
  static tournaments = [
    {
      id: 54,
      type: 1,
      isEnabled: true,
      minVersion: "0.56",
      startTime: new Date(),
      endTime: new Date(Date.now() + 5 * 365 * 24 * 60 * 60 * 1000),
      nameKey: "<color=#00FFFF>Stumble Pity 1v1",
      descriptionKey: "sgpity 1v1 tournamentX!",
      listItemBackgroundImage: "IceSki_Background_Image_Tournaments_Card",
      detailsPanelBackgroundImage: "IceSki_Background_Image_Tournaments",
prizeBannerColour: "#29ffdb3b",
headerColour: "#32ffd3ff",
mapListGradientColourTop: "#5bffb2ff",
mapListGradientColourBottom: "#3cffffff",
      listPriority: 2,
      minPlayers: 2,
      maxPlayers: 2,
      maxRounds: 1,
      minMatchmakingSeconds: 10,
      entryCurrencyType: "gems",
      entryCurrencyCost: 50,
      entryCurrencyType2: "tournament_ticket_legendary",
      entryCurrencyCost2: 1,
      areEmotesRestricted: true,
      prohibitedEmotes: [1, 2, 3, 4, 6, 7, 8, 9, 10],
detailsPanelBorderColourTop: "#6EC9FF",
detailsPanelBorderColourBottom: "#3DA6FF",
colourData: {
  detailsPanelMainColour: "#55BFFF",
  detailsPanelBorderColour: "#66CCFF",
  headerGradientRight: "#3DA6FF",
  headerGradientLeft: "#8ED8FF",
  infoWidgetsGradientRight: "#4BB7FF",
  infoWidgetsGradientLeft: "#9BE1FF",
  infoWidgetsBorderColour: "#8ED8FF"
},
      rounds: [
        {
          roundOrder: 1,
          maxPlayersToProgress: 1,
          minPlayersPerMatch: 2,
          maxPlayersPerMatch: 2,
          areLevelsRestricted: true,
          permittedLevels: ["level19_block"]
        }
      ],
      awards: [
        {
          placementRangeLowest: 1,
          placementRangeHighest: 1,
          awardId: 4,
          type: "CURRENCY",
          amount: 400,
          awardJson: { name: "gems" }
        },
        {
          placementRangeLowest: 1,
          placementRangeHighest: 1,
          awardId: 2,
          type: "CURRENCY",
          amount: 50,
          awardJson: { name: "trophies" }
        },
        {
          placementRangeLowest: 1,
          placementRangeHighest: 1,
          awardId: 3,
          type: "CURRENCY",
          amount: 5,
          awardJson: { name: "crowns" }
        }
      ]
    },
    {
      id: 1009,
      type: 1,
      isEnabled: true,
      minVersion: "0.56",
      startTime: new Date(),
      endTime: new Date(Date.now() + 5 * 365 * 24 * 60 * 60 * 1000),
      nameKey: "<color=#00FFFF>Stumble Pity 1v1",
      descriptionKey: "sgpity 1v1 tournamentX!",
      listItemBackgroundImage: "IceSki_Background_Image_Tournaments_Card",
      detailsPanelBackgroundImage: "IceSki_Background_Image_Tournaments",
      prizeBannerColour: "#29ffdb3b",
      headerColour: "#32ffd3ff",
      mapListGradientColourTop: "#5bffb2ff",
      mapListGradientColourBottom: "#3cffffff",
      listPriority: 3,
      minPlayers: 2,
      maxPlayers: 2,
      maxRounds: 1,
      minMatchmakingSeconds: 10,
      entryCurrencyType: "gems",
      entryCurrencyCost: 50,
      entryCurrencyType2: "tournament_ticket_legendary",
      entryCurrencyCost2: 1,
      areEmotesRestricted: true,
      prohibitedEmotes: [1, 2, 3, 4, 6, 7, 8, 9, 10],
      detailsPanelBorderColourTop: "#6EC9FF",
      detailsPanelBorderColourBottom: "#3DA6FF",
      colourData: {
        detailsPanelMainColour: "#55BFFF",
        detailsPanelBorderColour: "#66CCFF",
        headerGradientRight: "#3DA6FF",
        headerGradientLeft: "#8ED8FF",
        infoWidgetsGradientRight: "#4BB7FF",
        infoWidgetsGradientLeft: "#9BE1FF",
        infoWidgetsBorderColour: "#8ED8FF"
      },
      rounds: [
        {
          roundOrder: 1,
          maxPlayersToProgress: 1,
          minPlayersPerMatch: 2,
          maxPlayersPerMatch: 2,
          areLevelsRestricted: true,
          permittedLevels: ["eventlevel13_block_legendary"]
        }
      ],
      awards: [
        {
          placementRangeLowest: 1,
          placementRangeHighest: 1,
          awardId: 4,
          type: "CURRENCY",
          amount: 400,
          awardJson: { name: "gems" }
        },
        {
          placementRangeLowest: 1,
          placementRangeHighest: 1,
          awardId: 2,
          type: "CURRENCY",
          amount: 50,
          awardJson: { name: "trophies" }
        },
        {
          placementRangeLowest: 1,
          placementRangeHighest: 1,
          awardId: 3,
          type: "CURRENCY",
          amount: 5,
          awardJson: { name: "crowns" }
        }
      ]
    },
    {
      id: 1010,
      type: 1,
      isEnabled: true,
      minVersion: "0.56",
      startTime: new Date(),
      endTime: new Date(Date.now() + 5 * 365 * 24 * 60 * 60 * 1000),
      nameKey: "<color=#00FFFF>Stumble Pity 1v1",
      descriptionKey: "sgpity 1v1 tournamentX!",
      listItemBackgroundImage: "IceSki_Background_Image_Tournaments_Card",
      detailsPanelBackgroundImage: "IceSki_Background_Image_Tournaments",
      prizeBannerColour: "#29ffdb3b",
      headerColour: "#32ffd3ff",
      mapListGradientColourTop: "#5bffb2ff",
      mapListGradientColourBottom: "#3cffffff",
      listPriority: 4,
      minPlayers: 2,
      maxPlayers: 2,
      maxRounds: 1,
      minMatchmakingSeconds: 10,
      entryCurrencyType: "gems",
      entryCurrencyCost: 50,
      entryCurrencyType2: "tournament_ticket_legendary",
      entryCurrencyCost2: 1,
      areEmotesRestricted: true,
      prohibitedEmotes: [1, 2, 3, 4, 6, 7, 8, 9, 10],
      detailsPanelBorderColourTop: "#6EC9FF",
      detailsPanelBorderColourBottom: "#3DA6FF",
      colourData: {
        detailsPanelMainColour: "#55BFFF",
        detailsPanelBorderColour: "#66CCFF",
        headerGradientRight: "#3DA6FF",
        headerGradientLeft: "#8ED8FF",
        infoWidgetsGradientRight: "#4BB7FF",
        infoWidgetsGradientLeft: "#9BE1FF",
        infoWidgetsBorderColour: "#8ED8FF"
      },
      rounds: [
        {
          roundOrder: 1,
          maxPlayersToProgress: 1,
          minPlayersPerMatch: 2,
          maxPlayersPerMatch: 2,
          areLevelsRestricted: true,
          permittedLevels: ["level15_laser"]
        }
      ],
      awards: [
        {
          placementRangeLowest: 1,
          placementRangeHighest: 1,
          awardId: 4,
          type: "CURRENCY",
          amount: 400,
          awardJson: { name: "gems" }
        },
        {
          placementRangeLowest: 1,
          placementRangeHighest: 1,
          awardId: 2,
          type: "CURRENCY",
          amount: 50,
          awardJson: { name: "trophies" }
        },
        {
          placementRangeLowest: 1,
          placementRangeHighest: 1,
          awardId: 3,
          type: "CURRENCY",
          amount: 5,
          awardJson: { name: "crowns" }
        }
      ]
    },
    {
      id: 1003,
      type: 1,
      isEnabled: true,
      minVersion: "0.56",
      startTime: new Date(),
      endTime: new Date(Date.now() + 5 * 365 * 24 * 60 * 60 * 1000),
      nameKey: "Mini Ranked 1v1",
      descriptionKey: "Mini Ranked: Laser Dash, Laser Tracer e Lava Land. Ganhe trofeus e suba no ranking!",
      listItemBackgroundImage: "Ranked_Background_Image_Tournaments_Card",
      detailsPanelBackgroundImage: "Ranked_Background_Image_Tournaments",
      prizeBannerColour: "#00FFCC",
      headerColour: "#00FFCC",
      mapListGradientColourTop: "#00FFCC",
      mapListGradientColourBottom: "#006666",
      listPriority: 5,
      minPlayers: 2,
      maxPlayers: 2,
      maxRounds: 1,
      minMatchmakingSeconds: 5,
      entryCurrencyType: "gems",
      entryCurrencyCost: 0,
      areEmotesRestricted: false,
      prohibitedEmotes: [],
      detailsPanelBorderColourTop: "#00FFCC",
      detailsPanelBorderColourBottom: "#006666",
      colourData: {
        detailsPanelMainColour: "#00CC99",
        detailsPanelBorderColour: "#00FFCC",
        headerGradientRight: "#00CC99",
        headerGradientLeft: "#00FFCC",
        infoWidgetsGradientRight: "#00CC99",
        infoWidgetsGradientLeft: "#009977",
        infoWidgetsBorderColour: "#00FFCC"
      },
      rounds: [
        {
          roundOrder: 1,
          maxPlayersToProgress: 1,
          minPlayersPerMatch: 2,
          maxPlayersPerMatch: 2,
          areLevelsRestricted: true,
          permittedLevels: ["L_062_LaserDashLegendary", "level15_laser", "level11_lava"]
        }
      ],
      awards: [
        { placementRangeLowest: 1, placementRangeHighest: 1, awardId: 1, type: "XP", amount: 200 },
        { placementRangeLowest: 1, placementRangeHighest: 1, awardId: 2, type: "TROPHIES", amount: 15 },
        { placementRangeLowest: 1, placementRangeHighest: 1, awardId: 3, type: "TOURNAMENTXP", amount: 50 },
        { placementRangeLowest: 1, placementRangeHighest: 1, awardId: 4, type: "CROWNS", amount: 1 }
      ]
    },
    {
      id: 1004,
      type: 1,
      isEnabled: true,
      minVersion: "0.56",
      startTime: new Date(),
      endTime: new Date(Date.now() + 5 * 365 * 24 * 60 * 60 * 1000),
      nameKey: "Mini Ranked 2v2",
      descriptionKey: "Mini Ranked em dupla: Laser Dash, Laser Tracer e Lava Land. Ganhe trofeus e suba no ranking!",
      listItemBackgroundImage: "Ranked_Background_Image_Tournaments_Card",
      detailsPanelBackgroundImage: "Ranked_Background_Image_Tournaments",
      prizeBannerColour: "#00FFCC",
      headerColour: "#00FFCC",
      mapListGradientColourTop: "#00FFCC",
      mapListGradientColourBottom: "#006666",
      listPriority: 6,
      minPlayers: 4,
      maxPlayers: 4,
      maxRounds: 1,
      minMatchmakingSeconds: 5,
      entryCurrencyType: "gems",
      entryCurrencyCost: 0,
      areEmotesRestricted: false,
      prohibitedEmotes: [],
      detailsPanelBorderColourTop: "#00FFCC",
      detailsPanelBorderColourBottom: "#006666",
      colourData: {
        detailsPanelMainColour: "#00CC99",
        detailsPanelBorderColour: "#00FFCC",
        headerGradientRight: "#00CC99",
        headerGradientLeft: "#00FFCC",
        infoWidgetsGradientRight: "#00CC99",
        infoWidgetsGradientLeft: "#009977",
        infoWidgetsBorderColour: "#00FFCC"
      },
      rounds: [
        {
          roundOrder: 1,
          maxPlayersToProgress: 1,
          minPlayersPerMatch: 4,
          maxPlayersPerMatch: 4,
          areLevelsRestricted: true,
          permittedLevels: ["L_062_LaserDashLegendary", "level15_laser", "level11_lava"]
        }
      ],
      awards: [
        { placementRangeLowest: 1, placementRangeHighest: 1, awardId: 1, type: "XP", amount: 200 },
        { placementRangeLowest: 1, placementRangeHighest: 1, awardId: 2, type: "TROPHIES", amount: 15 },
        { placementRangeLowest: 1, placementRangeHighest: 1, awardId: 3, type: "TOURNAMENTXP", amount: 50 },
        { placementRangeLowest: 1, placementRangeHighest: 1, awardId: 4, type: "CROWNS", amount: 1 }
      ]
    },
    {
      id: 1005,
      type: 1,
      isEnabled: true,
      minVersion: "0.56",
      startTime: new Date(),
      endTime: new Date(Date.now() + 5 * 365 * 24 * 60 * 60 * 1000),
      nameKey: "Mini Ranked 3v3",
      descriptionKey: "Mini Ranked em trio: Laser Dash, Laser Tracer e Lava Land. Ganhe trofeus e suba no ranking!",
      listItemBackgroundImage: "Ranked_Background_Image_Tournaments_Card",
      detailsPanelBackgroundImage: "Ranked_Background_Image_Tournaments",
      prizeBannerColour: "#00FFCC",
      headerColour: "#00FFCC",
      mapListGradientColourTop: "#00FFCC",
      mapListGradientColourBottom: "#006666",
      listPriority: 7,
      minPlayers: 6,
      maxPlayers: 6,
      maxRounds: 1,
      minMatchmakingSeconds: 5,
      entryCurrencyType: "gems",
      entryCurrencyCost: 0,
      areEmotesRestricted: false,
      prohibitedEmotes: [],
      detailsPanelBorderColourTop: "#00FFCC",
      detailsPanelBorderColourBottom: "#006666",
      colourData: {
        detailsPanelMainColour: "#00CC99",
        detailsPanelBorderColour: "#00FFCC",
        headerGradientRight: "#00CC99",
        headerGradientLeft: "#00FFCC",
        infoWidgetsGradientRight: "#00CC99",
        infoWidgetsGradientLeft: "#009977",
        infoWidgetsBorderColour: "#00FFCC"
      },
      rounds: [
        {
          roundOrder: 1,
          maxPlayersToProgress: 1,
          minPlayersPerMatch: 6,
          maxPlayersPerMatch: 6,
          areLevelsRestricted: true,
          permittedLevels: ["L_062_LaserDashLegendary", "level15_laser", "level11_lava"]
        }
      ],
      awards: [
        { placementRangeLowest: 1, placementRangeHighest: 1, awardId: 1, type: "XP", amount: 200 },
        { placementRangeLowest: 1, placementRangeHighest: 1, awardId: 2, type: "TROPHIES", amount: 15 },
        { placementRangeLowest: 1, placementRangeHighest: 1, awardId: 3, type: "TOURNAMENTXP", amount: 50 },
        { placementRangeLowest: 1, placementRangeHighest: 1, awardId: 4, type: "CROWNS", amount: 1 }
      ]
    }
  ];

  static resetTimers(startedAt = new Date()) {
    const start = new Date(startedAt);
    const end = new Date(start.getTime() + 5 * 365 * 24 * 60 * 60 * 1000);

    for (const tournament of TournamentXController.tournaments) {
      tournament.startTime = new Date(start.getTime() - 24 * 60 * 60 * 1000);
      tournament.endTime = new Date(end);
    }

    for (const season of TournamentXController.seasons) {
      season.startTime = start.toISOString();
      season.endTime = end.toISOString();
    }

    return start;
  }

  static seasons = [
    {
      awards: [
        { amount: 1, awardId: 1, awardJson: { id: "SKIN330" }, type: "SKIN", xp: 5 },
        { amount: 100, awardId: 2, awardJson: { name: "gems" }, type: "CURRENCY", xp: 10 },
        { amount: 1, awardId: 3, awardJson: { id: "SKIN438" }, type: "SKIN", xp: 15 },
        { amount: 1, awardId: 4, awardJson: { id: "Emote047_XmasSkull" }, type: "EMOTE", xp: 20 },
        { amount: 50, awardId: 5, awardJson: { name: "dust" }, type: "CURRENCY", xp: 25 },
        { amount: 1, awardId: 6, awardJson: { id: "emote_thumb" }, type: "EMOTE", xp: 30 },
        { amount: 50, awardId: 7, awardJson: { name: "dusy" }, type: "CURRENCY", xp: 35 },
        { amount: 1, awardId: 8, awardJson: { id: "SKIN210" }, type: "SKIN", xp: 40 },
        { amount: 1, awardId: 9, awardJson: { id: "Emote060_HoldingTears" }, type: "EMOTE", xp: 45 },
        { amount: 1, awardId: 10, awardJson: { id: "SKIN123" }, type: "SKIN", xp: 50 },
        { amount: 20, awardId: 11, awardJson: { name: "gems" }, type: "CURRENCY", xp: 55 },
        { amount: 1, awardId: 12, awardJson: { id: "Emote032_RedCard" }, type: "EMOTE", xp: 60 },
        { amount: 50, awardId: 13, awardJson: { name: "dust" }, type: "CURRENCY", xp: 65 },
        { amount: 1, awardId: 14, awardJson: { id: "SKIN148" }, type: "SKIN", xp: 70 },
        { amount: 1, awardId: 15, awardJson: { id: "emote_dab" }, type: "EMOTE", xp: 75 },
        { amount: 75, awardId: 16, awardJson: { name: "dust" }, type: "CURRENCY", xp: 80 },
        { amount: 20, awardId: 17, awardJson: { name: "gems" }, type: "CURRENCY", xp: 85 },
        { amount: 1, awardId: 18, awardJson: { id: "emote_go" }, type: "EMOTE", xp: 90 },
        { amount: 50, awardId: 19, awardJson: { name: "dust" }, type: "CURRENCY", xp: 95 },
        { amount: 1, awardId: 20, awardJson: { id: "SKIN365" }, type: "SKIN", xp: 100 },
        { amount: 10, awardId: 21, awardJson: { name: "gems" }, type: "CURRENCY", xp: 105 },
        { amount: 50, awardId: 22, awardJson: { name: "gems" }, type: "CURRENCY", xp: 110 },
        { amount: 1, awardId: 23, awardJson: { id: "emote_skull" }, type: "EMOTE", xp: 115 },
        { amount: 1, awardId: 24, awardJson: { id: "SKIN195" }, type: "SKIN", xp: 120 },
        { amount: 50, awardId: 25, awardJson: { name: "dust" }, type: "CURRENCY", xp: 125 },
        { amount: 20, awardId: 26, awardJson: { name: "gems" }, type: "CURRENCY", xp: 130 },
        { amount: 1, awardId: 27, awardJson: { id: "SKIN51" }, type: "SKIN", xp: 135 },
        { amount: 1, awardId: 28, awardJson: { id: "Emote057_PartyPop" }, type: "EMOTE", xp: 140 },
        { amount: 50, awardId: 29, awardJson: { name: "dust" }, type: "CURRENCY", xp: 145 },
        { amount: 1, awardId: 30, awardJson: { id: "SKIN444" }, type: "SKIN", xp: 150 },
        { amount: 1, awardId: 999, awardJson: { id: "SKIN375" }, type: "SKIN", xp: 999 }
      ],
      backgroundImageKey: "",
      descriptionKey: "",
      endTime: new Date(Date.now() + 5 * 365 * 24 * 60 * 60 * 1000).toISOString(),
      id: 1,
      isEnabled: true,
      nameKey: "TOURNAMENTS",
      claimSeasonReward: true,
      startTime: new Date().toISOString()
    }
  ];

  static getSeasons(req, res) {
    try {
      res.status(200).json(TournamentXController.seasons);
    } catch (err) {
      res.status(500).json({ message: "erro interno" });
    }
  }

  static generateEncryptedEntry(partyData, userData) {
    const dataToEncrypt = {
      partyId: partyData.partyId,
      tournamentId: partyData.tournamentId,
      userId: userData.id,
      stumbleId: userData.stumbleId,
      username: userData.username,
      timestamp: Date.now(),
      players: partyData.players.map(p => ({
        stumbleId: p.stumbleId,
        username: p.username
      }))
    };

    const jsonString = JSON.stringify(dataToEncrypt);
    return CryptoUtils.Encrypt(jsonString);
  }

  // Torneios de TESTE da LISTA ("Novos Torneios"): cada um muda uma coisa em relacao ao torneio 1.
  // Todos sao completos (nenhum campo apagado). Desligue com TOURNAMENT_DEBUG=0 no .env.
  static buildDebugTournaments() {
    const clone = (o) => JSON.parse(JSON.stringify(o));
    const base = TournamentXController.tournaments[0];
    const make = (id, label, mutate) => {
      const t = clone(base);
      t.id = id;
      t.nameKey = `TESTE ${label}`;
      t.listPriority = 100 + (id % 100);
      mutate(t);
      return t;
    };
    return [
      make(401, "T0 - type 0", (t) => { t.type = 0; }),
      make(402, "T2 - type 2", (t) => { t.type = 2; }),
      make(403, "T3 - type 3", (t) => { t.type = 3; }),
      make(404, "S - season 1", (t) => { t.seasonId = 1; t.tournamentSeasonId = 1; t.season = 1; }),
      make(405, "F - fim em 7 dias", (t) => { t.endTime = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(); }),
      make(406, "G - entrada gratis", (t) => { t.entryCurrencyCost = 0; t.entryCurrencyCost2 = 0; })
    ];
  }

  // O cliente (GUITournamentXListItem.ValidateData) esconde o torneio se nao tiver:
  //  - pelo menos 3 premios que NAO sejam de XP de torneio ("non-TXP awards")
  //  - pelo menos 3 premios de XP de torneio ("SeasonXPAwards")
  // Aqui completamos o que faltar, sem alterar a definicao original.
  static withValidAwards(tournament) {
    const t = JSON.parse(JSON.stringify(tournament));
    const TXP = String(process.env.TXP_AWARD_TYPE || "TOURNAMENTXP");
    const isTxp = (a) => String(a.type).toUpperCase() === TXP.toUpperCase();
    const awards = Array.isArray(t.awards) ? t.awards : [];
    let nextId = awards.reduce((m, a) => Math.max(m, Number(a.awardId) || 0), 0) + 1;

    const currencyFill = [
      { name: "gems", amount: 100 },
      { name: "trophies", amount: 10 },
      { name: "crowns", amount: 1 },
      { name: "dust", amount: 10 }
    ];
    const present = new Set(awards.filter((a) => !isTxp(a) && a.awardJson && a.awardJson.name).map((a) => a.awardJson.name));
    let nonTxp = awards.filter((a) => !isTxp(a)).length;
    for (const c of currencyFill) {
      if (nonTxp >= 3) break;
      if (present.has(c.name)) continue;
      awards.push({ placementRangeLowest: 1, placementRangeHighest: 1, awardId: nextId++, type: "CURRENCY", amount: c.amount, awardJson: { name: c.name } });
      present.add(c.name);
      nonTxp++;
    }

    const txpPlan = [
      { lo: 1, hi: 1, amount: 100 },
      { lo: 2, hi: 2, amount: 50 },
      { lo: 3, hi: 5, amount: 25 }
    ];
    let txp = awards.filter(isTxp).length;
    for (const p of txpPlan) {
      if (txp >= 3) break;
      awards.push({ placementRangeLowest: p.lo, placementRangeHighest: p.hi, awardId: nextId++, type: TXP, amount: p.amount });
      txp++;
    }

    t.awards = awards;
    return t;
  }

  static  getActive(req, res) {
    try {
      const now = new Date();
      const debugOn = process.env.TOURNAMENT_DEBUG === "1";
      const clientVersion = String((req.user && req.user.version) || "");
      const matchesOnlyVersion = (t) => {
        if (!t.onlyVersion) return true;
        const only = String(t.onlyVersion);
        return clientVersion === only || clientVersion.startsWith(only + ".");
      };
      const raw = (debugOn
        ? [...TournamentXController.tournaments, ...TournamentXController.buildDebugTournaments()]
        : TournamentXController.tournaments).filter(matchesOnlyVersion);
      const list = raw.map((t) => TournamentXController.withValidAwards(t));
      Console.log("TournamentX", `active: enviando ${list.length} torneio(s) [ids ${list.map(t => t.id).join(",")}] | user=${req.user ? req.user.username : "?"} | version=${clientVersion || "-"} | agora=${now.toISOString()} | start=${list[0] ? new Date(list[0].startTime).toISOString() : "-"} | ua=${req.headers["user-agent"] || "-"}`);
      res.status(200).json({ AreAdditionalTournamentsVersionRestricted: false, UserActiveTournaments: list });
    } catch (err) {
      console.error("erro:", err);
      res.status(500).json({ message: "erro interno" });
    }
  }

  static async generatePartyId() {
    for (let i = 0; i < 10; i++) {
      const id = Math.floor(100000 + Math.random() * 900000);
      const taken = await database.collections.Parties.findOne({ partyId: id });
      if (!taken) return id;
    }
    return Date.now();
  }

  static async join(req, res) {
    try {
      const { user } = req;
      const tournamentId = parseInt(req.params.tournamentId);
      const tournament = TournamentXController.tournaments.find(t => t.id === tournamentId);

      if (!tournament) {
        Console.log("LeagueArena", `Tournament not found: ${tournamentId}`);
        return res.status(404).json({ message: "torneio nao encontrado" });
      }
      if (!tournament.isEnabled) {
        Console.log("LeagueArena", `Tournament disabled: ${tournamentId}`);
        return res.status(400).json({ message: "torneio desativado" });
      }

      const now = new Date();
      if (now < tournament.startTime || now > tournament.endTime) {
        Console.log("LeagueArena", `Tournament not active: ${tournamentId}`);
        return res.status(400).json({ message: "torneio nao esta ativo no momento" });
      }

      if (tournament.entryCurrencyCost > 0) {
        const userBalance = UserModel.getBalanceAmount(user, tournament.entryCurrencyType);
        if (userBalance < tournament.entryCurrencyCost) {
          Console.log("LeagueArena", `Insufficient balance for user ${user.username} to join tournament ${tournamentId}`);
          return res.status(400).json({
            message: `saldo insuficiente de ${tournament.entryCurrencyType}`
          });
        }
        await UserModel.removeBalance(user.deviceId, tournament.entryCurrencyType, tournament.entryCurrencyCost);
      }

      const existingParty = await database.collections.Parties.findOne({
        tournamentId: tournament.id,
        "players.stumbleId": user.stumbleId
      });

      if (existingParty) {
        await database.collections.Parties.deleteOne({ partyId: existingParty.partyId });
      }

      const partySize = Number(tournament.maxPlayers) || 2;
      let availableParty = await database.collections.Parties.findOne({
        tournamentId: tournament.id,
        $expr: { $lt: [{ $size: "$players" }, partySize] },
        status: "waiting"
      });

      if (!availableParty) {
        availableParty = {
          partyId: await TournamentXController.generatePartyId(),
          tournamentId: tournament.id,
          tournamentName: tournament.nameKey,
          players: [],
          status: "waiting",
          createdAt: new Date(),
          maxPlayers: partySize
        };
        await database.collections.Parties.insertOne(availableParty);
      }

      const playerData = {
        stumbleId: user.stumbleId,
        userId: user.id,
        username: user.username,
        joinedAt: new Date()
      };

      await database.collections.Parties.updateOne(
        { partyId: availableParty.partyId },
        { $push: { players: playerData } }
      );

      const updatedParty = await database.collections.Parties.findOne({ partyId: availableParty.partyId });

      if (updatedParty.players.length >= partySize) {
        await database.collections.Parties.updateOne(
          { partyId: availableParty.partyId },
          { $set: { status: "full" } }
        );
      }

      const encryptedEntry = TournamentXController.generateEncryptedEntry(updatedParty, user);

      Console.log("LeagueArena", `User ${user.username} is joining tournament ${tournamentId} in party ${availableParty.partyId}`);
      const response = {
        entryToken: tournamentId + Date.now().toString() + Math.floor(1000 + Math.random() * 9000).toString(),
        MatchmakerTag: availableParty.partyId,
        requestId: user.stumbleId
      };
     Console.log("LeagueArena", `User ${user.username} joined tournament ${tournamentId} in party ${availableParty.partyId}`);
      res.status(200).json(response);
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: "erro interno do servidor" });
    }
  }

  static async leave(req, res) {
    try {
      const { user } = req;
      const tournamentId = parseInt(req.params.tournamentId);

      const party = await database.collections.Parties.findOne({
        tournamentId: tournamentId,
        "players.stumbleId": user.stumbleId
      });

      if (party) {
        await database.collections.Parties.deleteOne({ partyId: party.partyId });
      }

      const tournament = TournamentXController.tournaments.find(t => t.id === tournamentId);
      if (tournament && tournament.entryCurrencyCost > 0) {
        await UserModel.addBalance(user.deviceId, tournament.entryCurrencyType, tournament.entryCurrencyCost);
      }
      Console.log("LeagueArena", `User ${user.username} left tournament ${tournamentId}`);
      res.status(200).json({ message: "left" });
    } catch (err) {
      Console.error(err);
      res.status(500).json({ message: "internal server error" });
    }
  }

  static async finish(req, res) {
  try {
    const { Round, TournamentId, EntryToken, SignedPayload } = req.body;
    const { user } = req;

    if (typeof Round === 'undefined') {
      return res.status(400).json({ mensagem: "precisa do round" });
    }

    if (!user || !user.stumbleId || !user.userProfile) {
      return res.status(400).json({ mensagem: "user invalido" });
    }

    const roundResult = parseInt(Round);
    if (isNaN(roundResult)) {
      return res.status(400).json({ mensagem: "round invalido" });
    }

    let gemsChange = 0;
    let crownsChange = 0;
    let pointsChange = 0;

    if (roundResult === 1) {
      gemsChange = 100;
      crownsChange = 1;
      pointsChange = 10;
    } else if (roundResult === 0) {
      crownsChange = -1;
      pointsChange = -10;
    }

    const currentCrowns = parseInt(user.userProfile.crowns) || 0;
    const currentTrophies = parseInt(user.userProfile.trophies) || 0;
    const currentSkill = parseInt(user.skillRating) || 0;

    const updatedUserProfile = {
      ...user.userProfile,
      crowns: Math.max(0, currentCrowns + crownsChange),
      trophies: Math.max(0, currentTrophies + pointsChange)
    };

    await UserModel.update(user.stumbleId, {
      crowns: Math.max(0, currentCrowns + crownsChange),
      skillRating: Math.max(0, currentSkill + pointsChange),
      userProfile: updatedUserProfile
    });

    if (gemsChange > 0) {
      await UserModel.addBalance(user.deviceId, "gems", gemsChange);
    }

    // ⭐ XP DA SEASON (SÓ SE GANHAR)
    if (roundResult === 1) {
      const seasonId = 1;

      const foundUser = await UserModel.findByStumbleId(user.stumbleId);

      let userSeasonData = foundUser.tournamentSeasons?.find(
        s => s.seasonId === seasonId
      );

      if (!userSeasonData) {
        userSeasonData = {
          seasonId: seasonId,
          xp: 0,
          claimedAwards: []
        };

        if (!foundUser.tournamentSeasons) {
          foundUser.tournamentSeasons = [userSeasonData];
        } else {
          foundUser.tournamentSeasons.push(userSeasonData);
        }
      }

      userSeasonData.xp += 1;

      await UserModel.update(user.stumbleId, {
        tournamentSeasons: foundUser.tournamentSeasons.map(s =>
          s.seasonId === seasonId ? userSeasonData : s
        )
      });
    }

    const updatedUser = await UserModel.findByStumbleId(user.stumbleId);

    console.log("Finalizei o round do " + user.username);

    res.status(200).json({
      TournamentId,
      Round: roundResult,
      EntryToken,
      SignedPayload,
      CollectedCurrencies: gemsChange > 0 ? ["gems", gemsChange] : [],
      User: updatedUser
    });

  } catch (err) {
    console.error("erro ao finalizar round de tourx:", err);
    res.status(500).json({ mensagem: "erro interno do servidor" });
  }
}

static async getSeasonProgress(req, res) {
    try {
      const { seasonId } = req.params;
      const { user } = req;

      const foundUser = await UserModel.findByStumbleId(user.stumbleId);

      if (!foundUser) {
        return res.status(404).json("putz vc n existe");
      }

      let userSeasonData = foundUser.tournamentSeasons?.find(season =>
        season.seasonId === parseInt(seasonId)
      );

      if (!userSeasonData) {
        userSeasonData = {
          seasonId: parseInt(seasonId),
          xp: 0,
          claimedAwards: []
        };

        if (!foundUser.tournamentSeasons) {
          foundUser.tournamentSeasons = [userSeasonData];
        } else {
          foundUser.tournamentSeasons.push(userSeasonData);
        }

        await UserModel.update(user.stumbleId, {
          tournamentSeasons: foundUser.tournamentSeasons
        });
      }

      const seasonProgress = {
        seasonId: parseInt(seasonId),
        userId: foundUser.id,
        xp: userSeasonData.xp,
        claimedAwards: userSeasonData.claimedAwards
      };

      res.status(200).json(seasonProgress);

    } catch (err) {
      Console.error('Tournament', 'Get season progress error:', err);
      res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async claimSeasonReward(req, res) {
    try {
      const { seasonId, awardId } = req.params;
      const { user } = req;

      const foundUser = await UserModel.findByStumbleId(user.stumbleId);
      if (!foundUser) {
        return res.status(404).json({ message: "User not found" });
      }

      const season = TournamentXController.seasons.find(s => s.id === parseInt(seasonId));
      if (!season) {
        return res.status(404).json({ message: "Season not found" });
      }

      const award = season.awards.find(a => a.awardId === parseInt(awardId));
      if (!award) {
        return res.status(404).json({ message: "Award not found" });
      }

      let userSeasonData = foundUser.tournamentSeasons?.find(s => s.seasonId === parseInt(seasonId));

      if (!userSeasonData) {
        userSeasonData = {
          seasonId: parseInt(seasonId),
          xp: 0,
          claimedAwards: []
        };

        if (!foundUser.tournamentSeasons) {
          foundUser.tournamentSeasons = [userSeasonData];
        } else {
          foundUser.tournamentSeasons.push(userSeasonData);
        }

        await UserModel.update(user.stumbleId, {
          tournamentSeasons: foundUser.tournamentSeasons
        });
      }

      if (userSeasonData.xp < award.xp) {
        return res.status(400).json({ message: "Insufficient XP to claim this award" });
      }

      if (userSeasonData.claimedAwards.includes(parseInt(awardId))) {
        return res.status(400).json({ message: "Award already claimed" });
      }

      let rewards = [];

      if (award.type === "CURRENCY") {
        const currencyName = award.awardJson.name;
        const currencyReward = {
          amount: award.amount,
          duplicateCurrencyAmount: 0,
          nestedRewards: [],
          sourceType: "TOURNAMENT_SEASON",
          type: "CURRENCY",
          typeInfo: currencyName
        };
        rewards.push(currencyReward);
        await UserModel.addBalance(user.stumbleId, currencyName, award.amount);
      } else if (award.type === "SKIN") {
        const skinId = award.awardJson.id;
        const wheelReward = {
          amount: 1,
          duplicateCurrencyAmount: 0,
          nestedRewards: [
            {
              amount: 1,
              duplicateCurrencyAmount: 0,
              nestedRewards: [],
              sourceType: "UNKNOWN",
              type: "SKIN",
              typeInfo: skinId
            }
          ],
          sourceType: "TOURNAMENT_SEASON",
          type: "WHEEL",
          typeInfo: "TOURNAMENT_SEASON_WHEEL"
        };
        rewards.push(wheelReward);
        await UserModel.addSkin(user.stumbleId, skinId);
      } else if (award.type === "EMOTE") {
        const emoteId = award.awardJson.id;
        const wheelReward = {
          amount: 1,
          duplicateCurrencyAmount: 0,
          nestedRewards: [
            {
              amount: 1,
              duplicateCurrencyAmount: 0,
              nestedRewards: [],
              sourceType: "UNKNOWN",
              type: "EMOTE",
              typeInfo: emoteId
            }
          ],
          sourceType: "TOURNAMENT_SEASON",
          type: "WHEEL",
          typeInfo: "TOURNAMENT_SEASON_WHEEL"
        };
        rewards.push(wheelReward);
        await database.addToUserArray({ stumbleId: user.stumbleId }, 'emotes', emoteId);
      } else if (award.type === "FOOTSTEPS") {
        const footstepId = award.awardJson.id;
        const wheelReward = {
          amount: 1,
          duplicateCurrencyAmount: 0,
          nestedRewards: [
            {
              amount: 1,
              duplicateCurrencyAmount: 0,
              nestedRewards: [],
              sourceType: "UNKNOWN",
              type: "FOOTSTEPS",
              typeInfo: footstepId
            }
          ],
          sourceType: "TOURNAMENT_SEASON",
          type: "WHEEL",
          typeInfo: "TOURNAMENT_SEASON_WHEEL"
        };
        rewards.push(wheelReward);
        await database.addToUserArray({ stumbleId: user.stumbleId }, 'footsteps', footstepId);
      }

      userSeasonData.claimedAwards.push(parseInt(awardId));
      await UserModel.update(user.stumbleId, {
        tournamentSeasons: foundUser.tournamentSeasons.map(s =>
          s.seasonId === parseInt(seasonId) ? userSeasonData : s
        )
      });

      const updatedUser = await UserModel.findByStumbleId(user.stumbleId);
      res.status(200).json({
        User: updatedUser,
        Rewards: rewards
      });

    } catch (err) {
      Console.error("TournamentX", "Error claiming season reward:", err);
      res.status(500).json({ message: "Internal server error" });
    }
  }
  

  static async getPartyInfo(req, res) {
    try {
      const { user } = req;
      const tournamentId = parseInt(req.params.tournamentId);

      const party = await database.collections.Parties.findOne({
        tournamentId: tournamentId,
        "players.stumbleId": user.stumbleId
      });

      if (!party) {
        Console.log("LeagueArena", `User ${user.username} is not in any party for tournament ${tournamentId}`);
        return res.status(404).json({ message: "nao esta em nenhuma partida" });
      }

      res.status(200).json({
        partyId: party.partyId,
        tournamentId: party.tournamentId,
        players: party.players,
        status: party.status,
        createdAt: party.createdAt
      });
    } catch (err) {
      Console.error("LeagueArena", "Error fetching party info:", err);
      res.status(500).json({ message: "erro interno do servidor" });
    }
  }

  static async cleanupParties() {
    try {
      const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
      
      await database.collections.Parties.deleteMany({
        createdAt: { $lt: oneHourAgo },
        status: { $in: ["waiting", "finished"] }
      });
Console.log("LeagueArena", "Cleaning up old parties");
    } catch (err) {
      Console.error("LeagueArena", "Error cleaning up parties:", err);
    }
  }
}

setInterval(() => {
  TournamentXController.cleanupParties();
}, 30 * 60 * 1000);

class MatchmakingController {
  static async getMatchmakingFilter(req, res) {
    try {
      const { deviceId } = req.query;
      
      if (!deviceId) {
        Console.error('Matchmaking', 'Missing deviceId in request');
        return res.status(400).json({ 
          error: "Bad Request",
          message: "deviceId query parameter is required" 
        });
      }

      const user = await UserModel.findByDeviceId(deviceId);
      
      if (!user) {
        Console.error('Matchmaking', `User not found for deviceId: ${deviceId}`);
        return res.status(404).json({ 
          error: "Not Found",
          message: "User not found" 
        });
      }

      const sharedType = process.env.sharedType || 'NULL';
      const version = user.version;

      const matchmakingFilter = `$StumbleLizzy_${version}_${sharedType}`;

      return res.status(200).json({ matchmakingFilter });
      
    } catch (err) {
      Console.error('Matchmaking', 'Filter error:', err);
      return res.status(500).json({ 
        error: "Internal Server Error",
        message: "An error occurred while generating matchmaking filter" 
      });
    }
  }
}


class SocialController {
  static async getInteractions(req, res) {
    try {
      const { user } = req;

      const friendIds = Array.isArray(user.friends) ? user.friends : [];
      const receivedRequests = Array.isArray(user.receivedFriendRequests) ? user.receivedFriendRequests : [];
      const receivedPartyInvites = Array.isArray(user.receivedPartyInvites) ? user.receivedPartyInvites : [];

      const friends = await database.collections.Users.find({ 
        stumbleId: { $in: friendIds } 
      }).project({ 
        id: 1,
        username: 1, 
        stumbleId: 1, 
        country: 1, 
        skillRating: 1,
        crowns: 1,
        experience: 1,
        equippedCosmetics: 1,
        lastLogin: 1
      }).toArray();

      const friendProfiles = friends.map(friend => ({
        userId: friend.id || 0,
        userName: friend.username || 'Unknown',
        title: "",
        country: friend.country || 'Unknown',
        trophies: friend.skillRating || 0,
        crowns: friend.crowns || 0,
        experience: friend.experience || 0,
        hiddenRating: Math.floor((friend.skillRating || 0) / 10),
        isOnline: true,
        lastSeenDate: friend.lastLogin ? friend.lastLogin.toISOString() : new Date().toISOString(),
        skin: friend.equippedCosmetics?.skin || 'SKIN1',
        nativePlatformName: "android",
        ranked: {
          currentSeasonId: "LIVE_RANKED_SEASON_12",
          currentRankId: 0,
          currentTierIndex: 0
        },
        flags: 0
      }));

      const pendingUsers = await database.collections.Users.find({
        stumbleId: { $in: receivedRequests }
      }).project({
        id: 1,
        username: 1,
        country: 1,
        skillRating: 1,
        crowns: 1,
        experience: 1,
        equippedCosmetics: 1,
        lastLogin: 1
      }).toArray();

      const friendRequestProfiles = pendingUsers.map(u => ({
        userId: u.id || 0,
        userName: u.username || 'Unknown',
        title: "",
        country: u.country || 'Unknown',
        trophies: u.skillRating || 0,
        crowns: u.crowns || 0,
        experience: u.experience || 0,
        hiddenRating: Math.floor((u.skillRating || 0) / 10),
        isOnline: true,
        lastSeenDate: u.lastLogin ? u.lastLogin.toISOString() : new Date().toISOString(),
        skin: u.equippedCosmetics?.skin || 'SKIN1',
        nativePlatformName: "android",
        ranked: {
          currentSeasonId: "LIVE_RANKED_SEASON_12",
          currentRankId: 0,
          currentTierIndex: 0
        },
        flags: 0
      }));

      const excludeIds = [...friendIds, ...receivedRequests, user.stumbleId].filter(id => id);

      const recommendedUsers = await database.collections.Users.aggregate([
        { 
          $match: { 
            stumbleId: { 
              $exists: true,
              $nin: excludeIds.length > 0 ? excludeIds : ['non-existent-id'] 
            },
            country: { $exists: true }
          }
        },
        { $sample: { size: 5 } },
        { $project: {
          id: 1,
          username: 1,
          country: 1,
          skillRating: 1,
          crowns: 1,
          experience: 1,
          equippedCosmetics: 1,
          lastLogin: 1
        }}
      ]).toArray();

      const recommendedProfiles = recommendedUsers.map(u => {
        const tags = [];
        if (u.country === user.country) tags.push("SAME_COUNTRY");
        if (Math.abs((u.skillRating || 0) - (user.skillRating || 0)) < 200) {
          tags.push("SIMILAR_SKILL");
        }

        return {
          tags: tags.length > 0 ? tags : ["SIMILAR_SKILL"],
          userProfile: {
            userId: u.id || 0,
            userName: u.username || 'Unknown',
            title: "",
            country: u.country || 'Unknown',
            trophies: u.skillRating || 0,
            crowns: u.crowns || 0,
            experience: u.experience || 0,
            hiddenRating: Math.floor((u.skillRating || 0) / 10),
            isOnline: true,
            lastSeenDate: u.lastLogin ? u.lastLogin.toISOString() : new Date().toISOString(),
            skin: u.equippedCosmetics?.skin || 'SKIN1',
            nativePlatformName: "android",
            ranked: {
              currentSeasonId: "LIVE_RANKED_SEASON_12",
              currentRankId: 0,
              currentTierIndex: 0
            },
            flags: 0
          }
        };
      });

      const partyInviteDetails = await Promise.all(
        receivedPartyInvites.map(async (invite) => {
          const fromUser = await database.collections.Users.findOne({ stumbleId: invite.fromStumbleId });
          return {
            fromUserId: invite.fromUserId,
            fromUsername: invite.fromUsername,
            fromStumbleId: invite.fromStumbleId,
            sentAt: invite.sentAt,
            fromUserProfile: fromUser ? {
              userId: fromUser.id || 0,
              userName: fromUser.username || 'Unknown',
              title: "",
              country: fromUser.country || 'Unknown',
              trophies: fromUser.skillRating || 0,
              crowns: fromUser.crowns || 0,
              experience: fromUser.experience || 0,
              hiddenRating: Math.floor((fromUser.skillRating || 0) / 10),
              isOnline: true,
              lastSeenDate: fromUser.lastLogin ? fromUser.lastLogin.toISOString() : new Date().toISOString(),
              skin: fromUser.equippedCosmetics?.skin || 'SKIN1',
              nativePlatformName: "android",
              ranked: {
                currentSeasonId: "LIVE_RANKED_SEASON_12",
                currentRankId: 0,
                currentTierIndex: 0
              },
              flags: 0
            } : null
          };
        })
      );

      res.status(200).json({
        friends: friendProfiles,
        friendRequests: friendRequestProfiles,
        partyInvites: partyInviteDetails,
        recommendedFriends: recommendedProfiles
      });

    } catch (err) {
      Console.error('Social', 'Get interactions error:', err);
      Console.log('Social', 'Error details:', err);
      res.status(500).json({
        message: 'erro interno',
        error: err.message 
      });
    }
  }
}

class TournamentController {
    static async login(req, res) {
        try {
            const user = await UserModel.findByDeviceId(req.user.deviceId);
            
            return res.status(200).json({
                userId: user.id,
                clientToken: user.token,
                photonJwt: user.photonJwt
            });

        } catch (error) {
            Console.error('TournamentLogin', error);
            return res.status(500).json({ message: 'Internal server error' });
        }
    }

    static async createTournament(req, res) {
        try {
            const { name, description, startTime, endTime, entryFee, maxPlayers, rewards } = req.body;
            
            if (!name || !startTime || !endTime) {
                return res.status(400).json({ message: 'Name, startTime and endTime are required' });
            }

            const tournament = {
                id: uuidv4(),
                name,
                description: description || "",
                startTime: new Date(startTime),
                endTime: new Date(endTime),
                entryFee: entryFee || 0,
                maxPlayers: maxPlayers || 1000,
                currentPlayers: 0,
                rewards: rewards || [],
                createdAt: new Date(),
                updatedAt: new Date(),
                isActive: true
            };

            const result = await database.collections.Tournaments.insertOne(tournament);
            
            if (result.acknowledged) {
                res.status(201).json({
                    message: 'Tournament created successfully',
                    tournament
                });
            } else {
                throw new Error('Failed to create tournament');
            }
        } catch (err) {
            Console.error('Tournament', 'Create error:', err);
            res.status(500).json({ message: 'Internal server error' });
        }
    }

    static async getActive(req, res) {
        try {
            const now = new Date();
            const activeTournaments = await database.collections.Tournaments.find({
                startTime: { $lte: now },
                endTime: { $gte: now },
                isActive: true
            }).sort({ startTime: 1 }).toArray();

            res.json(activeTournaments);
        } catch (err) {
            Console.error('Tournament', 'Get active error:', err);
            res.status(500).json({ message: 'Internal server error' });
        }
    }

    static async getTournamentById(req, res) {
        try {
            const { id } = req.params;
            
            if (!id) {
                return res.status(400).json({ message: 'Tournament ID is required' });
            }

            const tournament = await database.collections.Tournaments.findOne({ id });
            
            if (!tournament) {
                return res.status(404).json({ message: 'Tournament not found' });
            }

            res.json(tournament);
        } catch (err) {
            Console.error('Tournament', 'Get by ID error:', err);
            res.status(500).json({ message: 'Internal server error' });
        }
    }

    static async joinTournament(req, res) {
        try {
            const { user } = req;
            const { tournamentId } = req.params;

            if (!tournamentId) {
                return res.status(400).json({ message: 'Tournament ID is required' });
            }

            const tournament = await database.collections.Tournaments.findOne({ 
                id: tournamentId,
                isActive: true
            });

            if (!tournament) {
                return res.status(404).json({ message: 'Tournament not found or inactive' });
            }

            const now = new Date();
            if (now < tournament.startTime) {
                return res.status(400).json({ message: 'Tournament has not started yet' });
            }

            if (tournament.currentPlayers >= tournament.maxPlayers) {
                return res.status(400).json({ message: 'Tournament is full' });
            }

            const existingParticipation = await database.collections.TournamentParticipants.findOne({
                tournamentId,
                userId: user.id
            });

            if (existingParticipation) {
                return res.status(400).json({ message: 'You have already joined this tournament' });
            }

            if (tournament.entryFee > 0) {
                const userBalance = UserModel.getBalanceAmount(user, 'gems');
                if (userBalance < tournament.entryFee) {
                    return res.status(400).json({ message: 'Not enough gems to join tournament' });
                }
                
                await UserModel.removeBalance(user.stumbleId, 'gems', tournament.entryFee);
            }

            await database.collections.TournamentParticipants.insertOne({
                id: uuidv4(),
                tournamentId,
                userId: user.id,
                username: user.username,
                joinTime: new Date(),
                score: 0,
                position: 0,
                rewardsClaimed: false
            });

            await database.collections.Tournaments.updateOne(
                { id: tournamentId },
                { $inc: { currentPlayers: 1 } }
            );

            res.json({
                message: 'Successfully joined tournament',
                tournamentId,
                entryFeePaid: tournament.entryFee
            });

        } catch (err) {
            Console.error('Tournament', 'Join error:', err);
            res.status(500).json({ message: 'Internal server error' });
        }
    }

    static async submitTournamentScore(req, res) {
        try {
            const { user } = req;
            const { tournamentId } = req.params;
            const { score } = req.body;

            if (!tournamentId) {
                return res.status(400).json({ message: 'Tournament ID is required' });
            }

            if (typeof score !== 'number' || score < 0) {
                return res.status(400).json({ message: 'Invalid score' });
            }

            const tournament = await database.collections.Tournaments.findOne({ 
                id: tournamentId,
                isActive: true
            });

            if (!tournament) {
                return res.status(404).json({ message: 'Tournament not found or inactive' });
            }

            const participation = await database.collections.TournamentParticipants.findOne({
                tournamentId,
                userId: user.id
            });

            if (!participation) {
                return res.status(400).json({ message: 'You have not joined this tournament' });
            }

            await database.collections.TournamentParticipants.updateOne(
                { id: participation.id },
                { $set: { score: Math.max(participation.score, score) } }
            );

            res.json({
                message: 'Score submitted successfully',
                tournamentId,
                newScore: score,
                previousScore: participation.score
            });

        } catch (err) {
            Console.error('Tournament', 'Submit score error:', err);
            res.status(500).json({ message: 'Internal server error' });
        }
    }

    static async getTournamentLeaderboard(req, res) {
        try {
            const { tournamentId } = req.params;
            const { limit = 50 } = req.query;

            if (!tournamentId) {
                return res.status(400).json({ message: 'Tournament ID is required' });
            }

            const tournament = await database.collections.Tournaments.findOne({ 
                id: tournamentId
            });

            if (!tournament) {
                return res.status(404).json({ message: 'Tournament not found' });
            }

            const leaderboard = await database.collections.TournamentParticipants
                .find({ tournamentId })
                .sort({ score: -1 })
                .limit(parseInt(limit))
                .project({
                    id: 1,
                    userId: 1,
                    username: 1,
                    score: 1,
                    position: 1
                })
                .toArray();

            if (leaderboard.length > 0) {
                let currentPosition = 1;
                let previousScore = leaderboard[0].score;

                for (let i = 0; i < leaderboard.length; i++) {
                    if (leaderboard[i].score < previousScore) {
                        currentPosition = i + 1;
                        previousScore = leaderboard[i].score;
                    }
                    leaderboard[i].position = currentPosition;
                }

                await Promise.all(leaderboard.map(async (entry, index) => {
                    await database.collections.TournamentParticipants.updateOne(
                        { 
                            tournamentId,
                            userId: entry.userId
                        },
                        { $set: { position: entry.position } }
                    );
                }));
            }

            res.json({
                tournamentId,
                tournamentName: tournament.name,
                leaderboard
            });

        } catch (err) {
            Console.error('Tournament', 'Leaderboard error:', err);
            res.status(500).json({ message: 'Internal server error' });
        }
    }

    static async claimTournamentRewards(req, res) {
        try {
            const { user } = req;
            const { tournamentId } = req.params;

            if (!tournamentId) {
                return res.status(400).json({ message: 'Tournament ID is required' });
            }

            const tournament = await database.collections.Tournaments.findOne({ 
                id: tournamentId
            });

            if (!tournament) {
                return res.status(404).json({ message: 'Tournament not found' });
            }

            const now = new Date();
            if (now < tournament.endTime) {
                return res.status(400).json({ message: 'Tournament has not ended yet' });
            }

            const participation = await database.collections.TournamentParticipants.findOne({
                tournamentId,
                userId: user.id
            });

            if (!participation) {
                return res.status(400).json({ message: 'You did not participate in this tournament' });
            }

            if (participation.rewardsClaimed) {
                return res.status(400).json({ message: 'You have already claimed your rewards' });
            }

            const reward = tournament.rewards.find(r => 
                participation.position >= r.positionRangeLowest && 
                participation.position <= r.positionRangeHighest
            );

            if (!reward) {
                return res.status(400).json({ message: 'No rewards available for your position' });
            }

            switch (reward.type) {
                case 'crowns':
                    await UserModel.addBalance(user.stumbleId, 'crowns', reward.amount);
                    break;
                case 'gems':
                    await UserModel.addBalance(user.stumbleId, 'gems', reward.amount);
                    break;
                case 'skins':
                    await UserModel.addSkin(user.stumbleId, reward.skinId);
                    break;
            }

            await database.collections.TournamentParticipants.updateOne(
                { id: participation.id },
                { $set: { rewardsClaimed: true } }
            );

            res.json({
                message: 'Rewards claimed successfully',
                rewards: reward
            });

        } catch (err) {
            Console.error('Tournament', 'Claim rewards error:', err);
            res.status(500).json({ message: 'Internal server error' });
        }
    }

    static async updateTournament(req, res) {
        try {
            const { id } = req.params;
            const updates = req.body;

            if (!id) {
                Console.error('Tournament', 'Tournament ID is required');
                return res.status(400).json({ message: 'Tournament ID is required' });
            }

            if (Object.keys(updates).length === 0) {
                Console.error('Tournament', 'No updates provided');
                return res.status(400).json({ message: 'No updates provided' });
            }

            updates.updatedAt = new Date();

            const result = await database.collections.Tournaments.updateOne(
                { id },
                { $set: updates }
            );

            if (result.matchedCount === 0) {
                return res.status(404).json({ message: 'Tournament not found' });
            }

            const updatedTournament = await database.collections.Tournaments.findOne({ id });

            res.json({
                message: 'Tournament updated successfully',
                tournament: updatedTournament
            });

        } catch (err) {
            Console.error('Tournament', 'Update error:', err);
            res.status(500).json({ message: 'Internal server error' });
        }
    }

    static async endTournament(req, res) {
        try {
            const { id } = req.params;

            if (!id) {
                Console.error('Tournament', 'Tournament ID is required');
                return res.status(400).json({ message: 'Tournament ID is required' });
            }

            const result = await database.collections.Tournaments.updateOne(
                { id },
                { 
                    $set: { 
                        isActive: false,
                        endTime: new Date(),
                        updatedAt: new Date()
                    } 
                }
            );

            if (result.matchedCount === 0) {
                Console.error('Tournament', 'Tournament not found:', id);
                return res.status(404).json({ message: 'Tournament not found' });
            }

            res.json({ message: 'Tournament ended successfully' });

        } catch (err) {
            Console.error('Tournament', 'End error:', err);
            res.status(500).json({ message: 'Internal server error' });
        }
    }
}

// Eventos da aba EVENTOS (duelo 1v1). Ficam aqui no backend, sem depender do shared.json.
function buildCustomEvents() {
  const now = new Date();
  const past = new Date(now.getTime() - 86400000);
  const future = new Date(now.getTime() + 86400000 * 3650);
  const platforms = ["ios", "android", "web", "steam"];

  const makeEvent = (id, name, description, descriptionTitle, levelId, roundTrophies, roundXp, iconKey, bannerKey) => ({
    Id: id,
    id: id,
    Name: name,
    name: name,
    type: "1v1",
    category: "events",
    time_remaining: `${Math.floor((future.getTime() - now.getTime()) / 86400000)}d ${Math.floor(((future.getTime() - now.getTime()) % 86400000) / 3600000)}h`,
    icon: iconKey,
    banner: bannerKey,
    rewards: { crowns: 1, stars: 500, xp: 500 },
    rounds: [
      {
        round: 1,
        name: "Ronda 1",
        map: levelId,
        rewards: { stars: roundTrophies, xp: roundXp }
      }
    ],
    buttons: { play: "Jogar", play_with_friends: "Jogar COM AMIGOS" },
    Description: description,
    DescriptionTitle: descriptionTitle,
    StartDateTime: past.toISOString(),
    EndDateTime: future.toISOString(),
    CollectRewardsEndDateTime: future.toISOString(),
    PreviewDateTime: past.toISOString(),
    Visible: true,
    Type: "PLAYABLE",
    BotsDisabled: true,
    CustomPartyAllowed: true,
    Players: 2,
    TeamPlayers: 1,
    MinMatchmakingSeconds: 15,
    MinVersion: "0.1",
    Platforms: platforms,
    EventRounds: [
      {
        RoundNumber: 1,
        LevelID: levelId,
        MaxPlayersToProgress: 1,
        MinPlayersPerMatch: 2,
        MaxPlayersPerMatch: 2,
        RoundRewards: [
          { type: "TROPHIES", min: roundTrophies, max: roundTrophies },
          { type: "XP", min: roundXp, max: roundXp }
        ]
      }
    ],
    WinnerRewards: {
      Rewards: [
        { type: "CROWNS", min: 1, max: 1 },
        { type: "TROPHIES", min: 500, max: 500 },
        { type: "XP", min: 500, max: 500 }
      ]
    },
    WinnerHiddenRating: 0,
    ExperienceId: "XPType_Duel",
    LeaderboardRewardsConfigId: "LeaderboardRewards_Rocket"
  });

  return [
    makeEvent("lt_duel_event", "LT Duel", "Play a 1v1 Duel with a random enemy", "LT Duel", "level15_laser", 150, 200, "lt_duel_icon", "lt_duel_banner"),
    makeEvent("bd_duel_event", "BD Duel", "Play a 1v1 Duel with a random enemy", "BD Duel", "level19_block", 150, 200, "bd_duel_icon", "bd_duel_banner")
  ];
}

function getAllGameEvents() {
  const base = Array.isArray(SharedData.GameEvents) ? SharedData.GameEvents : [];
  const custom = buildCustomEvents();
  const ids = new Set(custom.map(e => e.Id));
  return [...custom, ...base.filter(e => !ids.has(e.Id))];
}

class EventsController {
  static async getActive(req, res) {
    try {
      const now = new Date();
      const past = new Date(now.getTime() - 86400000);
      const future = new Date(now.getTime() + 86400000 * 30);

      const customEvent = {
        Id: "disco_fever_event",
        Name: "Disco Fever: MrBeast",
        Description: "Dance for your life in Disco Drop! Be the last one standing!",
        DescriptionTitle: "Disco Fever",
        StartDateTime: past.toISOString(),
        EndDateTime: future.toISOString(),
        CollectRewardsEndDateTime: future.toISOString(),
        PreviewDateTime: past.toISOString(),
        Visible: true,
        Type: "PLAYABLE",
        BotsDisabled: true,
        CustomPartyAllowed: true,
        Players: 1,
        TeamPlayers: 1,
        MinMatchmakingSeconds: 15,
        MinVersion: "0.1",
        Platforms: ["ios", "android", "web", "steam"]
      };

      const baseEvents = Array.isArray(SharedData.GameEvents) ? SharedData.GameEvents : [];
      const events = baseEvents.map(e => ({
        ...e,
        StartDateTime: past.toISOString(),
        EndDateTime: future.toISOString(),
        Platforms: ["ios", "android", "web", "steam"],
        Visible: true
      }));

      if (!events.find(e => e.Id === customEvent.Id)) {
        events.unshift(customEvent);
      }

      for (const custom of buildCustomEvents()) {
        if (!events.find(e => e.Id === custom.Id)) events.unshift(custom);
      }

      // O cliente espera um ARRAY puro (igual /tournamentx/active).
      // Devolver objeto com chaves fazia a aba EVENTOS ficar vazia.
      return res.status(200).json(events);

    } catch (err) {
      Console.error("GameEvents", "Error:", err);
      return res.status(500).json({ message: "internal error" });
    }
  } // <-- FECHA getActive

  static async join(req, res) {
    try {
      const { user } = req;
      const { EventId } = req.body || {};

      if (!EventId) {
        Console.log("GameEvents", `User ${user?.username || "Unknown"} missing EventId`);
        return res.status(400).json({ message: "eventid required" });
      }

      const events = getAllGameEvents();
      const event = events.find(e => e.Id === EventId);

      if (!event) {
        return res.status(404).json({ message: "evento nao encontrado" });
      }

      const now = new Date();
      const start = new Date(event.StartDateTime);
      const end = new Date(event.EndDateTime);

      if (!(start <= now && now <= end)) {
        return res.status(400).json({ message: "evento nao esta ativo" });
      }

      return res.status(200).json({
        EventId,
        status: "joined"
      });

    } catch (err) {
      Console.error("GameEvents", "Error:", err);
      return res.status(500).json({ message: "internal error" });
    }
  }
}
class CheatController {
  static async reportCheat(req, res) {
    try {
      const { user } = req;
      const { reason } = req.body;

      if (!reason) {
        return res.status(400).json({ 
          success: false, 
          message: 'Reason is required' 
        });
      }

      const cheatReport = {
        id: CryptoUtils.GenerateId(),
        deviceId: user.deviceId,
        reason: reason.trim(),
        timestamp: new Date()
      };

      await database.collections.Anticheat.insertOne(cheatReport);

      Console.log('Anticheat', `cheat report from ${user.username}: ${reason}`);

      return res.status(200).json({ 
        success: true, 
        message: 'Cheat report submitted successfully',
        reportId: cheatReport.id
      });

    } catch (err) {
      Console.error('Anticheat', 'Report error:', err);
      return res.status(500).json({ 
        success: false, 
        message: 'Internal server error' 
      });
    }
  }
}

class InventoryController {
  static async addTag(req, res) {
    try {
      const { identifier, tagName } = req.body;
      
      if (!identifier || !tagName) {
        Console.error('Inventory', 'Missing identifier or tagName in request body');
        return res.status(400).json({ message: 'Identifier and tagName are required' });
      }

      const finalTag = tagName;

      let user;
      if (!isNaN(identifier)) {
        user = await UserModel.findById(parseInt(identifier));
      } else {
        user = await database.getUserByQuery({ 
          username: { $regex: new RegExp(`^${identifier}$`, 'i') } 
        });
      }

      if (!user) {
        Console.error('Inventory', 'User not found:', identifier);
        return res.status(404).json({ message: 'User not found' });
      }

      const existingTag = user.inventory.find(item => 
        item.itemType === "TAG" && item.item === finalTag
      );

      if (existingTag) {
        Console.error('Inventory', 'User already has this tag:', user.id);
        return res.status(409).json({ message: 'User already has this tag' });
      }

      const newTagItem = {
        userId: user.id,
        itemId: Math.floor(Math.random() * 10000) + 8000,
        itemType: "TAG",
        item: finalTag,
        amount: 1,
        acquiredDate: new Date()
      };

      await database.collections.Users.updateOne(
        { id: user.id },
        { $push: { inventory: newTagItem } }
      );

      const updatedUser = await UserModel.findById(user.id);
      
      res.status(200).json({ 
        message: 'Tag added successfully',
        tag: finalTag,
        user: {
          id: updatedUser.id,
          username: updatedUser.username,
          stumbleId: updatedUser.stumbleId
        }
      });

    } catch (err) {
      Console.error('Inventory', 'Error adding tag:', err);
      res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async removeTag(req, res) {
    try {
      const { identifier, tagName } = req.body;
      
      if (!identifier || !tagName) {
        return res.status(400).json({ message: 'Identificador e nome da tag sao obrigatorios' });
      }

      const tagToFind = tagName;

      let user;
      if (!isNaN(identifier)) {
        user = await UserModel.findById(parseInt(identifier));
      } else {
        user = await database.getUserByQuery({ 
          username: { $regex: new RegExp(`^${identifier}$`, 'i') } 
        });
      }

      if (!user) {
        Console.error('Inventory', 'User not found:', identifier);
        return res.status(404).json({ message: 'User not found' });
      }

      const tagToRemove = user.inventory.find(item => 
        item.itemType === "TAG" && item.item === tagToFind
      );

      if (!tagToRemove) {
        Console.error('Inventory', 'User does not have this tag:', user.id);
        return res.status(404).json({ message: 'Este usuario nao possui esta tag' });
      }

      await database.collections.Users.updateOne(
        { id: user.id },
        { $pull: { inventory: { itemId: tagToRemove.itemId } } }
      );

      const updatedUser = await UserModel.findById(user.id);
      
      res.status(200).json({ 
        message: 'Tag removed successfully',
        removedTag: tagToRemove.item,
        user: {
          id: updatedUser.id,
          username: updatedUser.username,
          stumbleId: updatedUser.stumbleId
        }
      });

    } catch (err) {
      Console.error('Inventory', 'Error removing tag:', err);
      res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async listTags(req, res) {
    try {
      const { identifier } = req.body;
      
      if (!identifier) {
        Console.error('Inventory', 'Missing identifier in request body');
        return res.status(400).json({ message: 'Identificador do usuaril e obrigatorio' });
      }

      let user;
      if (!isNaN(identifier)) {
        user = await UserModel.findById(parseInt(identifier));
      } else {
        user = await database.getUserByQuery({ 
          username: { $regex: new RegExp(`^${identifier}$`, 'i') } 
        });
      }

      if (!user) {
        Console.error('Inventory', `User not found: ${identifier}`);
        return res.status(404).json({ message: 'User not found' });
      }

      const tags = user.inventory.filter(item => item.itemType === "TAG");
      
      res.status(200).json({ 
        userId: user.id,
        userName: user.username,
        tags: tags.map(tag => ({
          itemId: tag.itemId,
          tag: tag.item,
          amount: tag.amount,
          acquiredDate: tag.acquiredDate
        }))
      });

    } catch (err) {
      Console.error('Inventory', 'Error listing tags:', err);
      res.status(500).json({ message: 'Erro interno do servidor' });
    }
  }
}



class CreatorCodeController {
  static creatorCodes = [
    { creatorCode: "Gbrzx", creatorName: "Gbrzx", reward: 1000 },
    { creatorCode: "Julia7mxzk", creatorName: "Julia7mxzk", reward: 1000 },
  ];

  static async support(req, res) {
    try {
      const { Code } = req.body;
      const { user } = req;

      if (!Code) {
        Console.error('CreatorCode', 'Missing Code in request body');
        return res.status(400).json({ message: 'code e obrigatorio' });
      }

      const creator = CreatorCodeController.creatorCodes.find(c => c.creatorCode === Code);
      if (!creator) {
        Console.error('CreatorCode', 'Invalid creator code:', Code);
        return res.status(404).json({ message: 'creator code invalido' });
      }

      const expirationDate = new Date();
      expirationDate.setDate(expirationDate.getDate() + 7);

      const foundUser = await UserModel.findByStumbleId(user.stumbleId);
      if (!foundUser) {
        Console.error('CreatorCode', 'User not found for stumbleId:', user.stumbleId);
        return res.status(404).json({ message: 'usuario nao encontrado' });
      }

      await UserModel.update(user.stumbleId, {
        "userProfile.creatorCode.code": Code,
        "userProfile.creatorCode.expirationDate": expirationDate,
      });

      res.json({ code: Code, expirationDate, reward: creator.reward });
    } catch (err) {
      Console.error('CreatorCode', 'Error:', err);
      res.status(500).json({ message: 'erro interno' });
    }
  }

  static async stopSupport(req, res) {
    try {
      const { user } = req;

      const foundUser = await UserModel.findByStumbleId(user.stumbleId);
      if (!foundUser) {
        Console.error('CreatorCode', 'User not found for stumbleId:', user.stumbleId);
        return res.status(404).json({ message: 'usuario nao encontrado' });
      }

      await UserModel.update(user.stumbleId, {
        "userProfile.creatorCode.code": "NOSUPORT"
      });

      res.json({ code: "" });
    } catch {
      res.status(500).json({ message: 'erro interno' });
    }
  }

  static async getCreator(req, res) {
    try {
      const { user } = req;

      const foundUser = await UserModel.findByStumbleId(user.stumbleId);
      if (!foundUser || !foundUser.userProfile || !foundUser.userProfile.creatorCode || foundUser.userProfile.creatorCode.code === "NOSUPORT") {
        return res.status(200).json({ code: "", expirationDate: null });
      }

      const { code, expirationDate } = foundUser.userProfile.creatorCode;
      return res.status(200).json({ code: code || "", expirationDate: expirationDate || null });
    } catch {
      res.status(500).json({ message: 'erro interno' });
    }
  }
}










function errorControll(err, req, res, next) {
  Console.error('Unhandled', 'Error:', err);
  res.status(500).json({ message: 'Internal server error' });
}

async function sendShared(req, res) {
  try {
    Console.log("Shared", "Sending shared to someone player");
    const shared = getSharedData();
    const requestPath = String(req.path || req.url || '').split('?')[0].replace(/\/+/g, '/').replace(/\/$/, '') || '/';
    if (requestPath === '/user/config') {
      // ETag unico impede 304, mantendo a serializacao/compressao padrao do Express.
      res.removeHeader('Last-Modified');
      res.set('ETag', `\"user-config-${crypto.randomBytes(12).toString('hex')}\"`);
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.set('Pragma', 'no-cache');
      res.set('Expires', '0');
      if (req.headers) {
        delete req.headers['if-none-match'];
        delete req.headers['if-modified-since'];
      }
      return res.status(200).json(shared);
    }
    res.set('Cache-Control', 'no-cache, must-revalidate');
    return res.json(shared);
  } catch (error) {
    Console.error("Shared", "Error sending shared:", error);
    return res.status(500).json({ error: "Error generating payload" });
  }
}

async function sendADM(req, res) {
  const admins = [1];
  const id = parseInt(req.query.id);

  if (!id) {
    return res.status(400).json("ERROR");
  }

  if (admins.includes(id)) {
    return res.status(200).json("OK");
  } else {
    return res.status(403).json("FORBIDDEN");
  }
}


async function OnlineCheck(req, res) {
  res.status(200).send("OK");
}
async function getAppId(req, res) {
  const appId = process.env.PHOTON_APP_ID || PHOTON_APP_ID_DEFAULT;
  const encryptionKey = crypto.createHash('sha256').update("Qz8gC5xK1nVZpb3AeTf6wDqMb2JLhY9R").digest();
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', encryptionKey, iv);
  let encrypted = cipher.update(appId, 'utf8', 'base64');
  encrypted += cipher.final('base64');

  res.status(200).json({
    iv: iv.toString('base64'),
    content: encrypted
  });
}


module.exports = {
  Database,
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
  generatePhotonJwt,
  getAppId,
  sendADM,
  reloadSharedData
};
