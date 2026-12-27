const fs = require('fs');
const path = require('path');
const root = __dirname;
const shared = JSON.parse(fs.readFileSync(path.join(root, 'shared.json'), 'utf8'));
const source = fs.readFileSync(path.join(root, 'BackendUtils.js'), 'utf8');
const settings = shared.GeneralSettings?.DropSettings || {};
const purchases = new Map((settings.Purchases || []).map(entry => [String(entry.ID).toLowerCase(), entry]));
const dropDefs = new Map((settings.DropDefs_v2 || []).map(entry => [String(entry.ID).toLowerCase(), entry]));
const skinDrops = (shared.GeneralSettings?.SkinDrops || []).filter(entry => ['COMMON', 'RARE'].includes(String(entry.Rarity || '').toUpperCase()));
if (skinDrops.length !== 2) throw new Error(`Esperadas duas configuracoes SkinDrops (COMMON/RARE), encontradas ${skinDrops.length}`);
for (const entry of skinDrops) {
  const purchaseId = String(entry.Name || entry.Rarity).toLowerCase();
  const rarity = String(entry.Rarity).toLowerCase();
  const purchase = purchases.get(purchaseId);
  const dropDef = dropDefs.get(rarity);
  if (!purchase || !dropDef) throw new Error(`Purchase ou DropDef ausente: ${entry.Rarity}`);
  if (!(purchase.Drops || []).some(id => String(id).toLowerCase() === rarity)) throw new Error(`Drop ${rarity} ausente em Purchases.${entry.Rarity}.Drops`);
  if (!(purchase.VisualDrops || []).some(id => String(id).toLowerCase() === rarity)) throw new Error(`Drop ${rarity} ausente em Purchases.${entry.Rarity}.VisualDrops`);
  const reward = dropDef.rewards?.[0];
  if (!reward || String(reward.type).toUpperCase() !== 'SKIN' || String(reward.typeInfo).toLowerCase() !== rarity) throw new Error(`DropDef ${rarity} nao representa a raridade correta`);
}
if (!source.includes('function resolveSkinDropGroup(skin, purchaseId)')) throw new Error('Resolver de DropGroup ausente');
if (!source.includes('DropGroup: dropGroup')) throw new Error('BackendReward nao usa o DropDef ID validado');
if (source.includes('DropGroup: rarity')) throw new Error('BackendReward ainda envia raridade uppercase como DropGroup');
console.log('OK: COMMON e RARE usam DropGroup IDs existentes, listados em Drops e VisualDrops e ligados aos DropDefs_v2 corretos.');
