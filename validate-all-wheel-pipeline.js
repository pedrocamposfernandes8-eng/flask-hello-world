const fs = require('fs');
const path = require('path');
const source = fs.readFileSync(path.join(__dirname, 'BackendUtils.js'), 'utf8');
const shared = JSON.parse(fs.readFileSync(path.join(__dirname, 'shared.json'), 'utf8'));
const handlers = ['purchaseLuckySpinWheel', 'purchaseGasha', 'purchaseDrop'];
for (const handler of handlers) {
  const start = source.indexOf(`static async ${handler}(`);
  if (start < 0) throw new Error(`Handler ausente: ${handler}`);
  const next = source.indexOf('\n  static async ', start + 1);
  const body = source.slice(start, next < 0 ? source.length : next);
  if (!body.includes('grantWheelRewards(')) throw new Error(`${handler} nao usa grantWheelRewards`);
}
for (const definition of shared.ShopDef?.Gachas || []) {
  const item = (shared.PurchasableItems || []).find(entry =>
    String(entry.Source || '').toLowerCase() === 'gacha' &&
    String(entry.Name || '').toLowerCase() === String(definition.PurchasableItem || definition.Id).toLowerCase()
  );
  if (!item) throw new Error(`PurchasableItem ausente: ${definition.Id}`);
  if (!Array.isArray(definition.RotationItemList) || !Array.isArray(item.rewards)) throw new Error(`Listas ausentes: ${definition.Id}`);
  if (definition.RotationItemList.length !== item.rewards.length) throw new Error(`Tamanho diferente: ${definition.Id}`);
  item.rewards.forEach((reward, index) => {
    if (!reward || !reward.type || !reward.typeInfo) throw new Error(`Reward invalido: ${definition.Id}[${index}]`);
    if (String(reward.typeInfo) !== String(definition.RotationItemList[index])) throw new Error(`Indice divergente: ${definition.Id}[${index}]`);
  });
}
if (!source.includes('pool = wheel.rewards.slice();')) throw new Error('Gacha nao preserva a lista original completa');
console.log(`OK: ${handlers.length} handlers usam o mesmo pipeline; ${shared.ShopDef?.Gachas?.length || 0} Gachas preservam seus itens e indices originais.`);
