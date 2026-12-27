feito por gbrzx


## Hotfix das roletas para Stumble Guys 0.63.2

Esta atualização incrementa `_SharedVersion` para 15. Além dos mappings de todas as roletas Gacha e das respostas isoladas por transação, espelha `VisualDrops` para COMMON/RARE/EPIC em `SkinDrops_v2.Purchases`, alinhando essa lista com `DropSettings.Purchases` e `DropDefs_v2`. O catálogo 0.63.2 não tinha esse campo na estrutura usada por versões anteriores; o alias compatível evita que `SpinHelper.CreateItems` receba a lista visual ausente ao alternar de uma roleta Gacha para uma SkinDrop. A Mythic/Special permanece em 32 segmentos e 400 gemas; duplicatas fora da Lucky Spin dão 500 dust.

Para instalar, faça backup, copie `BackendUtils.js` e `shared.json` preservando `.env`, reinicie a API e o jogo. Confirme que `/user/config` retorna HTTP 200 com `_SharedVersion: 15`. Execute `node test-special-spin-smoke.js` para validar mappings Gacha, alias `SkinDrops_v2.VisualDrops` e a sequência special→Mythic/Special→COMMON.
