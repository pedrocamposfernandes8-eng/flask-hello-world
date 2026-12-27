// Smoke test em memoria para special_emote_gacha: premia, inventario, payload e duplicatas.
// Execucao: npm ci --ignore-scripts && node test-special-spin-smoke.js
process.env.mongoUri = process.env.mongoUri || 'mongodb://stub';
process.env.Salt = process.env.Salt || 'x';
process.env.LeagueSalt = process.env.LeagueSalt || 'x';
process.env.LoginSalt = process.env.LoginSalt || 'x';
process.env.LeagueLoginSalt = process.env.LeagueLoginSalt || 'x';

const Module = require('module');
const assert = require('assert');
const path = require('path');
const stores = {};

function matches(doc, query = {}) {
  return Object.entries(query).every(([key, value]) => {
    if (key === 'balances.name') return (doc.balances || []).some(balance => balance.name === value);
    if (key.includes('.')) {
      const [root, field] = key.split('.');
      const item = doc[root];
      if (Array.isArray(item)) return item.some(entry => entry && entry[field] === value);
    }
    return doc[key] === value;
  });
}

function setPath(doc, key, value, query) {
  if (key === 'balances.$.amount') {
    const currency = query['balances.name'];
    const balance = (doc.balances || []).find(entry => entry.name === currency);
    if (balance) balance.amount = value;
    return;
  }
  const parts = key.split('.');
  let target = doc;
  while (parts.length > 1) {
    const part = parts.shift();
    target[part] = target[part] || {};
    target = target[part];
  }
  target[parts[0]] = value;
}

function collection(name) {
  const docs = stores[name] || (stores[name] = []);
  return {
    docs,
    findOne: async query => docs.find(doc => matches(doc, query)) || null,
    find: query => ({
      toArray: async () => docs.filter(doc => matches(doc, query)),
      sort() { return this; },
      limit() { return this; }
    }),
    insertOne: async doc => { docs.push(doc); return { insertedId: doc._id }; },
    insertMany: async list => { docs.push(...list); return {}; },
    deleteMany: async () => { docs.length = 0; return {}; },
    countDocuments: async query => docs.filter(doc => matches(doc, query)).length,
    createIndex: async () => 'ok',
    createIndexes: async () => ['ok'],
    updateOne: async (query, update) => {
      const doc = docs.find(entry => matches(entry, query));
      if (!doc) return { matchedCount: 0, modifiedCount: 0 };
      for (const [key, value] of Object.entries(update.$set || {})) setPath(doc, key, value, query);
      for (const [key, value] of Object.entries(update.$push || {})) {
        doc[key] = doc[key] || [];
        if (value && Array.isArray(value.$each)) doc[key].push(...value.$each);
        else doc[key].push(value);
      }
      for (const [key, value] of Object.entries(update.$addToSet || {})) {
        doc[key] = doc[key] || [];
        const values = value && Array.isArray(value.$each) ? value.$each : [value];
        for (const entry of values) if (!doc[key].includes(entry)) doc[key].push(entry);
      }
      for (const [key, value] of Object.entries(update.$pull || {})) {
        const values = value && Array.isArray(value.$in) ? value.$in : [value];
        doc[key] = (doc[key] || []).filter(entry => !values.includes(entry));
      }
      return { matchedCount: 1, modifiedCount: 1 };
    }
  };
}

class MongoClient {
  async connect() {}
  db() { return { collection }; }
}
const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === 'mongodb') return { MongoClient, ObjectId: class ObjectId { constructor(value) { this.value = value; } } };
  return originalLoad.call(this, request, ...args);
};

const backend = require(path.join(__dirname, 'BackendUtils.js'));
const shared = JSON.parse(require('fs').readFileSync(path.join(__dirname, 'shared.json'), 'utf8'));
const WHEEL_ID = 'special_emote_gacha';
const MYTHIC_SKIN_WHEEL_ID = 'mythic_special_skin_gacha';
const fail = message => { throw new Error(message); };
const mockResponse = () => {
  const response = { code: 200, body: null, status(code) { response.code = code; return response; }, json(body) { response.body = body; return response; } };
  return response;
};

(async () => {
  await new Promise(resolve => setTimeout(resolve, 50));
  const users = collection('Users');
  const user = {
    stumbleId: 'TEST-ACCOUNT', deviceId: 'TEST-DEVICE', username: 'test', token: 'test-token', id: 1, version: '0.63.2',
    skins: [], emotes: [], actionEmotes: [], animations: [], footsteps: [],
    balances: [{ name: 'gems', amount: 100000 }, { name: 'dust', amount: 0 }],
    Rewards: [], battlePass: {}, inventory: [], lastLuckySpin: new Date(0),
    creationDate: new Date(), lastLogin: new Date(), equippedCosmetics: { skin: 'SKIN1' }
  };
  users.docs.length = 0;
  users.docs.push(user);

  const cfgResponse = mockResponse();
  await backend.UserController.getConfig({}, cfgResponse);
  assert.strictEqual(cfgResponse.code, 200, 'getConfig nao retornou 200');
  const config = cfgResponse.body;
  assert.strictEqual(config._SharedVersion, 17, 'getConfig nao anuncia shared v17');
  const universalDropDefs = config.GeneralSettings.DropSettings.DropDefs_v2;
  for (const definition of config.ShopDef.Gachas) {
    const item = config.PurchasableItems.find(entry => entry.Name === (definition.PurchasableItem || definition.Id));
    if (!item || String(item.Source).toLowerCase() !== 'gacha') continue;
    const purchase = config.GeneralSettings.DropSettings.Purchases.find(entry => entry.ID === item.Name);
    assert(purchase && purchase.VisualDrops.length === 32 && purchase.Drops.length === 100,
      `mapping universal ausente/incompleto para ${item.Name}`);
    assert.strictEqual(item.rewards.length, 32, `${item.Name} nao tem 32 rewards`);
    item.rewards.forEach((reward, index) => {
      assert.strictEqual(purchase.VisualDrops[index], reward.dropGroup, `${item.Name} VisualDrops desalinhado no segmento ${index}`);
      assert(universalDropDefs.some(dropDef => dropDef.ID === reward.dropGroup), `${item.Name} DropDef ausente: ${reward.dropGroup}`);
    });
  }
  const skinDropPurchases = config.GeneralSettings.SkinDrops_v2.Purchases;
  for (const purchase of skinDropPurchases) {
    const source = config.GeneralSettings.DropSettings.Purchases.find(entry => entry.ID === purchase.ID);
    if (!source || !Array.isArray(source.VisualDrops)) continue;
    assert(Array.isArray(purchase.VisualDrops) && purchase.VisualDrops.length === 32,
      `SkinDrops_v2.VisualDrops ausente para ${purchase.ID}`);
    assert.deepStrictEqual(purchase.VisualDrops, source.VisualDrops,
      `SkinDrops_v2.VisualDrops desalinhado para ${purchase.ID}`);
  }
  for (const id of [WHEEL_ID, MYTHIC_SKIN_WHEEL_ID]) {
    const purchase = config.GeneralSettings.DropSettings.Purchases.find(entry => entry.ID === id);
    assert(purchase && purchase.Drops.length === 100 && purchase.VisualDrops.length === 32,
      `DropSettings.Purchases incompleto para ${id}`);
  }
  const wheelDefinition = config.ShopDef.Gachas.find(entry => entry.Id === WHEEL_ID);
  const purchasable = config.PurchasableItems.find(entry => entry.Name === WHEEL_ID);
  assert(wheelDefinition && purchasable, 'roleta nao foi publicada em ShopDef.Gachas/PurchasableItems');
  assert.strictEqual(wheelDefinition.RotationItemList.length, 32, 'lista visual nao tem 32 segmentos');
  assert.strictEqual(purchasable.rewards.length, 32, 'pool nao tem 32 entradas');

  const mythicDefinition = config.ShopDef.Gachas.find(entry => entry.Id === MYTHIC_SKIN_WHEEL_ID);
  const mythicItem = config.PurchasableItems.find(entry => entry.Name === MYTHIC_SKIN_WHEEL_ID);
  assert(mythicDefinition && mythicItem, 'roleta Mythic/Special nao foi publicada no shared 0.63.2');
  assert.strictEqual(mythicDefinition.Version, '0.63.2', 'versao da roleta Mythic/Special incorreta');
  assert.strictEqual(mythicDefinition.RotationItemList.length, 32, 'roleta Mythic/Special nao tem 32 segmentos');
  assert.strictEqual(mythicItem.rewards.length, 32, 'rewards Mythic/Special nao correspondem aos segmentos');
  assert.strictEqual(mythicItem.prices?.[0]?.amount, 750, 'roleta Mythic/Special nao custa 750 dust');
  assert.strictEqual(mythicItem.prices?.[0]?.currency, 'dust', 'preco Mythic/Special nao usa dust');
  for (let index = 0; index < 32; index++) {
    const reward = mythicItem.rewards[index];
    assert.strictEqual(reward.type, 'SKIN', `recompensa Mythic/Special ${index} nao e skin`);
    assert.strictEqual(reward.typeInfo, mythicDefinition.RotationItemList[index], `segmento/reward Mythic/Special ${index} nao corresponde`);
    assert(['mythic', 'special'].includes(String(reward.dropGroup).toLowerCase()), `DropGroup Mythic/Special ausente no segmento ${index}`);
  }

  const uniqueIds = [...new Set(purchasable.rewards.map(reward => reward.typeInfo))];
  assert.strictEqual(uniqueIds.length, 17, 'o pool nao contem os 17 emotes esperados');
  const emoteCatalog = new Set((config.Emotes_v2 || []).map(emote => emote.ID));
  uniqueIds.forEach(id => assert(emoteCatalog.has(id), `emote sem entrada Emotes_v2: ${id}`));

  const actionMap = new Map((config.ActionEmotes?.ActionEmotes || [])
    .filter(entry => entry.OldSocialEmoteId && entry.Id)
    .map(entry => [entry.OldSocialEmoteId, entry.Id]));
  const expectedActionIds = new Set(uniqueIds.map(id => actionMap.get(id)).filter(Boolean));
  let rollIndex = 0;
  const originalRandom = Math.random;
  Math.random = () => {
    const current = rollIndex++;
    return current < 17 ? (current % 17 + 0.5) / 17 : 0.5;
  };

  const winningIds = [];
  for (const count of [10, 7]) {
    const response = mockResponse();
    await backend.EconomyController.purchaseGasha({
      user: await users.findOne({ stumbleId: 'TEST-ACCOUNT' }),
      params: { itemId: WHEEL_ID, count: String(count) }, query: {}, body: {}, headers: {}
    }, response);
    assert.strictEqual(response.code, 200, `purchaseGasha respondeu HTTP ${response.code}: ${JSON.stringify(response.body)}`);
    const rewards = response.body?.User?.Rewards || [];
    assert.strictEqual(rewards.length, count, `esperava ${count} rewards, recebi ${rewards.length}`);
    for (const reward of rewards) {
      assert.strictEqual(reward.Type, 'EMOTE', `tipo inesperado: ${reward.Type}`);
      assert(uniqueIds.includes(reward.TypeInfo), `reward fora do pool: ${reward.TypeInfo}`);
      const dropDef = config.GeneralSettings.DropSettings.DropDefs_v2.find(entry => entry.ID === reward.DropGroup);
      assert(dropDef?.rewards?.some(entry => entry.type === 'EMOTE' && entry.typeInfo === reward.TypeInfo),
        `DropGroup ausente/invalido para emote ${reward.TypeInfo}: ${reward.DropGroup}`);
      assert.strictEqual(reward.DropDefID, reward.DropGroup, `DropDefID ausente para emote ${reward.TypeInfo}`);
      winningIds.push(reward.TypeInfo);
    }
  }
  Math.random = originalRandom;

  const stored = await users.findOne({ stumbleId: 'TEST-ACCOUNT' });
  assert.strictEqual(new Set(winningIds).size, 17, 'o teste nao selecionou os 17 emotes');
  for (const id of uniqueIds) assert(stored.emotes.includes(id), `nao foi persistido em Users.emotes: ${id}`);
  for (const id of expectedActionIds) assert(stored.actionEmotes.includes(id), `nao foi persistido em Users.actionEmotes: ${id}`);

  const duplicateResponse = mockResponse();
  Math.random = () => 0;
  await backend.EconomyController.purchaseGasha({
    user: await users.findOne({ stumbleId: 'TEST-ACCOUNT' }),
    params: { itemId: WHEEL_ID, count: '1' }, query: {}, body: {}, headers: {}
  }, duplicateResponse);
  Math.random = originalRandom;
  assert.strictEqual(duplicateResponse.code, 200, 'giro duplicado falhou');
  assert.strictEqual(duplicateResponse.body?.User?.Rewards?.length, 1,
    'resposta do giro especial repetiu recompensas de uma roleta anterior');
  const afterDuplicate = await users.findOne({ stumbleId: 'TEST-ACCOUNT' });
  const dust = afterDuplicate.balances.find(balance => balance.name === 'dust');
  assert.strictEqual(dust.amount, 500, 'emote especial duplicado nao creditou 500 dust');

  const lastPayload = duplicateResponse.body.User;
  for (const id of uniqueIds) assert(lastPayload.Emotes.includes(id), `payload User.Emotes nao inclui ${id}`);
  for (const id of expectedActionIds) assert(lastPayload.ActionEmotes.includes(id), `payload User.ActionEmotes nao inclui ${id}`);
  await backend.UserModel.addBalance('TEST-DEVICE', 'dust', 10000);
  const gemsBeforeMythic = (await users.findOne({ stumbleId: 'TEST-ACCOUNT' })).balances.find(balance => balance.name === 'dust').amount;
  const mythicResponse = mockResponse();
  Math.random = () => 0;
  await backend.EconomyController.purchaseGasha({
    user: await users.findOne({ stumbleId: 'TEST-ACCOUNT' }),
    params: { itemId: MYTHIC_SKIN_WHEEL_ID, count: '1' }, query: {}, body: {}, headers: {}
  }, mythicResponse);
  Math.random = originalRandom;
  assert.strictEqual(mythicResponse.code, 200, `giro Mythic/Special falhou: ${JSON.stringify(mythicResponse.body)}`);
  assert.strictEqual(mythicResponse.body?.User?.Rewards?.length, 1,
    'resposta Mythic/Special trouxe recompensas antigas junto com o prêmio atual');
  const mythicWin = mythicResponse.body?.User?.Rewards?.[0];
  assert.strictEqual(mythicWin?.Type, 'SKIN', 'roleta Mythic/Special nao entregou skin');
  assert(['mythic', 'special'].includes(String(mythicWin?.DropGroup).toLowerCase()), `DropGroup ausente na resposta Mythic: ${mythicWin?.DropGroup}`);
  assert.strictEqual(mythicWin.DropDefID, mythicWin.DropGroup, 'DropDefID ausente na resposta Mythic/Special');
  const userAfterMythic = await users.findOne({ stumbleId: 'TEST-ACCOUNT' });
  assert(userAfterMythic.skins.includes(mythicWin.TypeInfo), `skin Mythic nao foi persistida: ${mythicWin.TypeInfo}`);
  assert.strictEqual(userAfterMythic.balances.find(balance => balance.name === 'dust').amount, gemsBeforeMythic - 750,
    'giro Mythic/Special nao debitou 750 dust');

  const normalResponse = mockResponse();
  Math.random = () => 0;
  await backend.EconomyController.purchaseDrop({
    user: await users.findOne({ stumbleId: 'TEST-ACCOUNT' }),
    params: { itemId: 'COMMON', count: '1' }, query: {}, body: {}, headers: {}
  }, normalResponse);
  Math.random = originalRandom;
  assert.strictEqual(normalResponse.code, 200, `giro normal COMMON falhou: ${JSON.stringify(normalResponse.body)}`);
  assert.strictEqual(normalResponse.body?.User?.Rewards?.length, 1,
    'resposta COMMON trouxe recompensas da roleta Mythic/Special');
  const normalWin = normalResponse.body?.User?.Rewards?.[0];
  assert.strictEqual(normalWin?.Type, 'SKIN', 'giro normal nao entregou skin');
  assert.notStrictEqual(normalWin?.TypeInfo, mythicWin?.TypeInfo,
    'o giro COMMON devolveu o item da roleta Mythic/Special anterior');
  assert(!['mythic', 'special'].includes(String(normalWin?.DropGroup).toLowerCase()),
    `DropGroup da roleta COMMON contaminado: ${normalWin?.DropGroup}`);
  assert.strictEqual(normalWin?.DropDefID, normalWin?.DropGroup, 'giro normal nao retornou DropDefID');
  assert(config.GeneralSettings.DropSettings.DropDefs_v2.some(entry => entry.ID === normalWin.DropDefID),
    `DropDefID normal nao existe no shared: ${normalWin.DropDefID}`);
  console.log(`OK: roletas especiais, Mythic/Special e normal COMMON com DropGroup/DropDefID; duplicata 500 dust e skin de 750 dust persistida.`);
  process.exitCode = 0;
  setTimeout(() => process.exit(0), 50);
})().catch(error => {
  console.error('FALHA:', error.stack || error);
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 50);
});