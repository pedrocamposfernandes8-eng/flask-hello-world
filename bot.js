const {
    Client,
    GatewayIntentBits,
    Events,
    EmbedBuilder,
    REST,
    Routes,
    ActivityType,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder
} = require('discord.js');
const { MongoClient } = require('mongodb');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

const mongoUri = process.env.mongoUri;
const dbName = 'StumblePity-DataBase';
const CARGO_PERMITIDO_ID = ['1586741608815001750', '1585299753409974381', '1585299753204326518'];
const CARGO_BOOSTER_ID ='1586742464444760164';

let mongoClient;
let usersCollection;

function escapeRegex(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripGameMarkup(value) {
    return String(value ?? '')
        .replace(/<color=[^>]+>/gi, '')
        .replace(/<#[0-9a-f]{3,8}>/gi, '')
        .replace(/<\/?sup>/gi, '')
        .replace(/<[^>]*>/g, '')
        .trim();
}

function getBaseName(user) {
    if (typeof user?.nameStyle?.originalName === 'string' && user.nameStyle.originalName.length) {
        return user.nameStyle.originalName;
    }
    return stripGameMarkup(user?.username || user?.userProfile?.userName || 'Player');
}

function playerIdFilter(playerId) {
    const value = String(playerId).trim();
    const conditions = [{ stumbleId: value }, { id: value }];
    if (/^-?\d+$/.test(value)) {
        const numericId = Number(value);
        if (Number.isSafeInteger(numericId)) conditions.push({ id: numericId }, { stumbleId: numericId });
    }
    return { $or: conditions };
}

async function findPlayer(playerId) {
    return usersCollection.findOne(playerIdFilter(playerId));
}

// Descobre os cargos do autor do comando sem depender do cache do gateway:
// usa o member do interaction e, se ele não vier, consulta a API direto.
async function resolveMemberInfo(interaction) {
    const cached = interaction.member;
    if (cached?.roles?.cache?.size) {
        return { roles: [...cached.roles.cache.keys()], premiumSince: cached.premiumSince ?? null };
    }

    try {
        const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
        const data = await rest.get(Routes.guildMember(interaction.guildId, interaction.user.id));
        return {
            roles: Array.isArray(data.roles) ? data.roles : [],
            premiumSince: data.premium_since ?? null
        };
    } catch (error) {
        console.error('🔴 Falha ao buscar o membro via REST:', error?.message || error);
        return null;
    }
}

async function setStyledName(user, originalName, formattedName, style) {
    await usersCollection.updateOne(
        { _id: user._id },
        {
            $set: {
                username: formattedName,
                'userProfile.userName': formattedName,
                nameStyle: { originalName, style, updatedAt: new Date() }
            }
        }
    );
}

async function setPlainName(user, newName) {
    await usersCollection.updateOne(
        { _id: user._id },
        {
            $set: { username: newName, 'userProfile.userName': newName },
            $unset: { nameStyle: '' }
        }
    );
}

function isValidHttpUrl(value) {
    try {
        const parsed = new URL(value);
        return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
        return false;
    }
}

async function connectDB() {
    if (!mongoUri) throw new Error('A variável mongoUri não foi configurada no .env.');
    mongoClient = new MongoClient(mongoUri);
    await mongoClient.connect();
    usersCollection = mongoClient.db(dbName).collection('Users');
    console.log('🟢 Bot conectado ao MongoDB!');
}

// Somente os comandos solicitados ficam registrados (sem /resetend).
const commands = [
    { name: 'claim', description: 'Adiciona o selo rosa [B] ao nome.', options: [{ name: 'playerid', description: 'ID do jogador', type: 3, required: true }] },
    { name: 'vipname', description: 'tag vip para vips da versão.', options: [{ name: 'playerid', description: ' redefinir ID do jogador', type: 3, required: true }] },
    { name: 'ban', description: 'Bane um jogador no database do jogo.', options: [{ name: 'playerid', description: 'ID do jogador', type: 3, required: true }, { name: 'reason', description: 'Motivo do banimento', type: 3, required: true }] },
    { name: 'download', description: 'download Pc and mob.', options: [{ name: 'mob_link', description: 'Link para Mob', type: 3, required: true }, { name: 'folder_link', description: 'Link da Game Folder', type: 3, required: true }, { name: 'dll_link', description: 'Link da DLL Pc', type: 3, required: true }, { name: 'descricao', description: 'Texto da descrição do embed (opcional)', type: 3, required: false }] },
    { name: 'pro', description: 'Aplica name of influenciador.', options: [{ name: 'playerid', description: 'ID do jogador', type: 3, required: true }] },
    { name: 'goat', description: 'name of goat.', options: [{ name: 'playerid', description: 'ID do jogador', type: 3, required: true }] },
    { name: 'boss', description: 'name of boss.', options: [{ name: 'playerid', description: 'ID do jogador', type: 3, required: true }] },
    { name: 'og', description: 'Aplica name of og.', options: [{ name: 'playerid', description: 'ID do jogador', type: 3, required: true }] },
    { name: 'setnick', description: 'Define um novo nick para o jogador.', options: [{ name: 'playerid', description: 'ID do jogador', type: 3, required: true }, { name: 'name', description: 'Novo nick', type: 3, required: true }] },
    { name: 'alterar_nick', description: 'Altera o nick de um jogador (disponível para todos).', options: [{ name: 'playerid', description: 'ID do jogador', type: 3, required: true }, { name: 'name', description: 'Novo nick', type: 3, required: true }] },
    { name: 'playerid', description: 'Altera o ID numérico do jogador.', options: [{ name: 'playerid', description: 'ID atual do jogador', type: 3, required: true }, { name: 'newid', description: 'Novo ID numérico', type: 4, required: true }] },
    { name: 'usersbanned', description: 'jogadores banido do database.' },
    { name: 'todos_jogadores', description: 'Lista todos os jogadores do database.' },
    { name: 'jogadoresonline', description: 'Lista os jogadores que estão online no jogo.' },
    {
        name: 'adicionar_roletas',
        description: 'Adiciona uma roleta de skins no jogo.',
        options: [
            { name: 'nome', description: 'Nome da roleta', type: 3, required: true },
            { name: 'skins', description: 'IDs das skins separados por vírgula', type: 3, required: true },
            { name: 'preco', description: 'Preço de cada giro', type: 4, required: true },
            {
                name: 'moeda',
                description: 'Moeda do preço',
                type: 3,
                required: true,
                choices: [
                    { name: 'dust', value: 'dust' },
                    { name: 'gems', value: 'gems' },
                    { name: 'coins', value: 'coins' }
                ]
            },
            {
                name: 'raridade',
                description: 'Raridade da roleta (padrão MYTHIC)',
                type: 3,
                required: false,
                choices: [
                    { name: 'MYTHIC', value: 'MYTHIC' },
                    { name: 'LEGENDARY', value: 'LEGENDARY' },
                    { name: 'EPIC', value: 'EPIC' },
                    { name: 'RARE', value: 'RARE' },
                    { name: 'COMMON', value: 'COMMON' }
                ]
            }
        ]
    },
    { name: 'umban', description: 'Desbanir um jogador.', options: [{ name: 'playerid', description: 'ID do jogador', type: 3, required: true }] },
];

client.once(Events.ClientReady, async (c) => {
    console.log(`🤖 Bot online: ${c.user.tag}`);
    console.log(`🏠 Servidores do bot: ${c.guilds.cache.size} -> ${[...c.guilds.cache.keys()].join(', ') || 'nenhum'}`);

    try {
        await connectDB();
    } catch (error) {
        console.error('🔴 Erro ao conectar ao MongoDB:', error);
    }

    const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
    try {
        await rest.put(Routes.applicationCommands(c.user.id), { body: commands });
        console.log(`✅ Lista de ${commands.length} comandos registrada. Comandos antigos removidos do registro global.`);
    } catch (error) {
        console.error('🔴 Erro ao registrar comandos:', error);
    }

    async function updateBotStatus() {
        if (!usersCollection) return;
        try {
            const totalPlayers = await usersCollection.countDocuments();
            c.user.setActivity(`${totalPlayers} Players`, { type: ActivityType.Watching });
        } catch (error) {
            console.error('Erro ao atualizar status:', error);
        }
    }
    await updateBotStatus();
    setInterval(updateBotStatus, 2 * 60 * 1000);
});

client.on(Events.InteractionCreate, async (interaction) => {
    // Menu de exclusão que vem junto do /todos_jogadores.
    if (interaction.isStringSelectMenu() && interaction.customId === 'excluir_jogadores') {
        const memberInfo = await resolveMemberInfo(interaction);
        if (!memberInfo) {
            return interaction.reply({ content: '❌ Não foi possível verificar suas permissões no servidor.', ephemeral: true });
        }
        if (!CARGO_PERMITIDO_ID.some(roleId => memberInfo.roles.includes(roleId))) {
            return interaction.reply({ content: '❌ Você não tem permissão para usar os comandos deste bot.', ephemeral: true });
        }
        if (!usersCollection) {
            return interaction.reply({ content: '⏳ Banco de dados indisponível. Confira a conexão MongoDB.', ephemeral: true });
        }

        const ids = [...new Set(interaction.values)].slice(0, 10);
        const removed = [];
        const missing = [];
        for (const playerId of ids) {
            const user = await findPlayer(playerId);
            if (!user) {
                missing.push(playerId);
                continue;
            }
            await usersCollection.deleteOne({ _id: user._id });
            removed.push(`${stripGameMarkup(user.username || user.userProfile?.userName || 'Sem nome')} (${user.id ?? user.stumbleId ?? playerId})`);
        }

        const parts = [];
        if (removed.length) parts.push(`🗑️ **Contas excluídas (${removed.length}):**\n${removed.join('\n')}`);
        if (missing.length) parts.push(`⚠️ **Não encontrados (${missing.length}):**\n${missing.join(', ')}`);
        parts.push('ℹ️ Ao entrar de novo no jogo, cada jogador cria uma conta nova automaticamente.');
        return interaction.update({ content: parts.join('\n\n').slice(0, 2000), embeds: [], components: [] });
    }

    if (!interaction.isChatInputCommand()) return;

    if (!interaction.inGuild()) {
        return interaction.reply({ content: '❌ Use este comando dentro do servidor.', ephemeral: true });
    }

    const { commandName } = interaction;

    // interaction.guild lê o cache do client e pode vir null mesmo com inGuild() true.
    // Os cargos vêm do próprio interaction (ou de uma chamada REST), então o comando
    // funciona mesmo sem o servidor em cache.
    const guild = interaction.guild ?? await interaction.client.guilds.fetch(interaction.guildId).catch(error => {
        console.error('🔴 Falha ao buscar o servidor:', error?.message || error);
        return null;
    });

    if (commandName !== 'changename') {
        const memberInfo = await resolveMemberInfo(interaction);
        if (!memberInfo) {
            return interaction.reply({ content: '❌ Não foi possível verificar suas permissões no servidor.', ephemeral: true });
        }

        if (commandName === 'claim') {
            const boosterRoleId = guild?.roles?.premiumSubscriberRole?.id;
            const isBooster = Boolean(memberInfo.premiumSince)
                || Boolean(boosterRoleId && memberInfo.roles.includes(boosterRoleId))
                || (CARGO_BOOSTER_ID !== '1586742464444760164' && memberInfo.roles.includes(CARGO_BOOSTER_ID));
            if (!isBooster) {
                return interaction.reply({ content: '❌ O comando /claim é exclusivo para quem está dando boost neste servidor.', ephemeral: true });
            }
        } else if (!CARGO_PERMITIDO_ID.some(roleId => memberInfo.roles.includes(roleId))) {
            return interaction.reply({ content: '❌ Você não tem permissão para usar os comandos deste bot.', ephemeral: true });
        }
    }

    if (!usersCollection) {
        return interaction.reply({ content: '⏳ Banco de dados indisponível. Confira a conexão MongoDB.', ephemeral: true });
    }

    try {
        if (['claim', 'vipname', 'pro', 'goat', 'boss', 'og'].includes(commandName)) {
            const playerId = interaction.options.getString('playerid');
            const user = await findPlayer(playerId);
            if (!user) return interaction.reply({ content: `❌ Jogador **${playerId}** não encontrado.`, ephemeral: true });

            const baseName = getBaseName(user);
            let formattedName;
            switch (commandName) {
                case 'claim': formattedName = `${baseName} <#FF10F0>[B]`; break;
                case 'vipname': formattedName = `${baseName}<color=yellow><sup>Vip`; break;
                case 'pro': formattedName = `<color=blue>${baseName}<color=yellow><sup>PRO`; break;
                case 'goat': formattedName = `<color=#00FFFF>${baseName}<color=yellow><sup>GOAT`; break;
                case 'boss': formattedName = `<color=orange>${baseName}<color=yellow><sup>BOSS`; break;
                case 'og': formattedName = `<color=red>${baseName}<color=yellow><sup>OG`; break;
            }
            await setStyledName(user, baseName, formattedName, commandName);
            return interaction.reply(`✅ Estilo **/${commandName}** aplicado ao jogador **${baseName}**.`);
        }

        if (commandName === 'setnick' || commandName === 'alterar_nick') {
            const playerId = interaction.options.getString('playerid');
            const newName = interaction.options.getString('name');

            // /alterar_nick: valida o nick já sem espaços nas pontas.
            // Conta caracteres Unicode corretamente (não usa o .length UTF-16).
            // Só permite letras, números, espaços, ponto, hífen e underline.
            if (commandName === 'changename') {
                const plainName = String(newName ?? '').trim();
                const characterCount = Array.from(plainName).length;

                if (characterCount < 8 || characterCount > 12) {
                    return interaction.reply({
                        content: `❌ O nick precisa ter de 8 a 12 caracteres. O nick informado tem ${characterCount}.`,
                        ephemeral: true
                    });
                }

                if (!/^[\p{L}\p{N} ._-]+$/u.test(plainName)) {
                    return interaction.reply({
                        content: '❌ Use somente letras, números, espaços, ponto (.), hífen (-) e underline (_). Cores, tags e códigos especiais não são permitidos.',
                        ephemeral: true
                    });
                }
            }

            const user = await findPlayer(playerId);
            if (!user) return interaction.reply({ content: `❌ Jogador **${playerId}** não encontrado.`, ephemeral: true });
            const finalName = commandName === 'changename' ? String(newName).trim() : newName;
            await setPlainName(user, finalName);
            return interaction.reply(`✅ Nick atualizado para **${finalName}**.`);
        }

        if (commandName === 'playerid') {
            const currentId = interaction.options.getString('playerid');
            const newId = interaction.options.getInteger('newid');
            const user = await findPlayer(currentId);
            if (!user) return interaction.reply({ content: `❌ Jogador **${currentId}** não encontrado.`, ephemeral: true });
            const duplicate = await usersCollection.findOne({ id: newId, _id: { $ne: user._id } });
            if (duplicate) return interaction.reply({ content: `❌ O ID **${newId}** já está em uso.`, ephemeral: true });
            await usersCollection.updateOne({ _id: user._id }, { $set: { id: newId } });
            return interaction.reply(`🆔 ID de **${stripGameMarkup(user.username)}** alterado para **${newId}**.`);
        }

        if (commandName === 'ban') {
            const playerId = interaction.options.getString('playerid');
            const reason = interaction.options.getString('reason');
            const user = await findPlayer(playerId);
            if (!user) return interaction.reply({ content: `❌ Jogador **${playerId}** não encontrado.`, ephemeral: true });
            await usersCollection.updateOne(
                { _id: user._id },
                { $set: { isBanned: true, banReason: reason, bannedAt: new Date(), bannedBy: interaction.user.id } }
            );
            return interaction.reply(`🔨 **Jogador marcado como banido no banco do jogo.**\n👤 ${stripGameMarkup(user.username)}\n📋 Motivo: ${reason}`);
        }

        if (commandName === 'umban') {
            const playerId = interaction.options.getString('playerid');
            const user = await findPlayer(playerId);
            if (!user) return interaction.reply({ content: `❌ Jogador **${playerId}** não encontrado.`, ephemeral: true });
            if (user.isBanned !== true) return interaction.reply({ content: 'ℹ️ Esse jogador não está banido.', ephemeral: true });
            await usersCollection.updateOne(
                { _id: user._id },
                { $set: { isBanned: false }, $unset: { banReason: '', bannedAt: '', bannedBy: '' } }
            );
            return interaction.reply(`🔓 Jogador desbanido: **${stripGameMarkup(user.username)}**.`);
        }

        if (commandName === 'usersbanned') {
            const total = await usersCollection.countDocuments({ isBanned: true });
            const banned = await usersCollection.find({ isBanned: true }).sort({ bannedAt: -1 }).limit(25).toArray();
            if (!total) return interaction.reply('✅ Não há jogadores banidos.');
            const lines = banned.map((user, index) => {
                const id = user.id ?? user.stumbleId ?? 'ID não informado';
                const name = stripGameMarkup(user.username || user.userProfile?.userName || 'Sem nome');
                const reason = String(user.banReason || 'Sem motivo').replace(/[\\r\\n]/g, ' ').slice(0, 100);
                return `**${index + 1}. ${name}** — ID: \`${id}\`\\nMotivo: ${reason}`;
            });
            const embed = new EmbedBuilder()
                .setColor('#E74C3C')
                .setTitle(`🔨 Jogadores banidos (${total})`)
                .setDescription(lines.join('\\n\\n').slice(0, 4000));
            if (total > banned.length) embed.setFooter({ text: `Mostrando ${banned.length} de ${total}.` });
            return interaction.reply({ embeds: [embed] });
        }

        if (commandName === 'todos_jogadores') {
            const total = await usersCollection.countDocuments();
            if (!total) return interaction.reply('ℹ️ Não há jogadores no database.');
            const players = await usersCollection.find({}).sort({ id: 1 }).limit(25).toArray();
            const lines = players.map((user, index) => {
                const id = user.id ?? user.stumbleId ?? 'ID não informado';
                const name = stripGameMarkup(user.username || user.userProfile?.userName || 'Sem nome');
                const banned = user.isBanned === true ? ' 🔨' : '';
                return `**${index + 1}. ${name}** — ID: \`${id}\`${banned}`;
            });
            const embed = new EmbedBuilder()
                .setColor('#3498DB')
                .setTitle(`👥 Jogadores (${total})`)
                .setDescription(lines.join('\n\n').slice(0, 4000));
            if (total > players.length) embed.setFooter({ text: `Mostrando ${players.length} de ${total}.` });

            const seen = new Set();
            const options = [];
            for (const user of players) {
                const id = String(user.id ?? user.stumbleId ?? '');
                if (!id || seen.has(id)) continue;
                seen.add(id);
                const name = (stripGameMarkup(user.username || user.userProfile?.userName || 'Sem nome') || 'Sem nome').slice(0, 80);
                options.push(new StringSelectMenuOptionBuilder()
                    .setLabel(`${name} — ${id}`.slice(0, 100))
                    .setValue(id)
                    .setDescription(user.isBanned === true ? 'Banido' : 'Ativo'));
            }
            if (!options.length) return interaction.reply({ embeds: [embed] });

            const select = new StringSelectMenuBuilder()
                .setCustomId('excluir_jogadores')
                .setPlaceholder('Selecione até 10 jogadores para excluir')
                .setMinValues(1)
                .setMaxValues(Math.min(10, options.length))
                .addOptions(options);
            const row = new ActionRowBuilder().addComponents(select);
            return interaction.reply({ embeds: [embed], components: [row] });
        }

        if (commandName === 'jogadoresonline') {
            // Mesmo critério do jogo (BackendUtils.checkOnlineUsers): online = login nos últimos 15 minutos.
            const ONLINE_THRESHOLD = 15 * 60 * 1000;
            const since = new Date(Date.now() - ONLINE_THRESHOLD);
            const filter = { lastLogin: { $gte: since } };

            const total = await usersCollection.countDocuments(filter);
            if (!total) {
                return interaction.reply('ℹ️ Nenhum jogador online nos últimos 15 minutos.');
            }

            const online = await usersCollection
                .find(filter)
                .sort({ lastLogin: -1 })
                .limit(50)
                .toArray();

            const lines = online.map((user, index) => {
                const id = user.id ?? user.stumbleId ?? 'ID não informado';
                const name = stripGameMarkup(user.username || user.userProfile?.userName || 'Sem nome');
                return `**${index + 1}. ${name}** — ID: \`${id}\``;
            });

            const embed = new EmbedBuilder()
                .setColor('#2ECC71')
                .setTitle(`🟢 Jogadores online (${total})`)
                .setDescription(lines.join('\n\n').slice(0, 4000));
            if (total > online.length) embed.setFooter({ text: `Mostrando ${online.length} de ${total}.` });
            return interaction.reply({ embeds: [embed] });
        }

        if (commandName === 'adicionar_roletas') {
            const nome = interaction.options.getString('nome');
            const skinsRaw = interaction.options.getString('skins');
            const preco = interaction.options.getInteger('preco');
            const moeda = interaction.options.getString('moeda');
            const raridade = (interaction.options.getString('raridade') || 'MYTHIC').toUpperCase();

            if (preco <= 0) {
                return interaction.reply({ content: '❌ O preço precisa ser maior que zero.', ephemeral: true });
            }

            const sharedPath = path.join(__dirname, 'shared.json');
            const shared = JSON.parse(fs.readFileSync(sharedPath, 'utf8'));
            const gachas = Array.isArray(shared.ShopDef?.Gachas) ? shared.ShopDef.Gachas : null;
            const items = Array.isArray(shared.PurchasableItems) ? shared.PurchasableItems : null;
            if (!gachas || !items) {
                return interaction.reply({ content: '❌ shared.json sem ShopDef.Gachas ou PurchasableItems.', ephemeral: true });
            }

            const templateDef = gachas.find(g => String(g?.Id || '').toLowerCase() === 'mythic_special_skin_gacha')
                || gachas.find(g => Array.isArray(g?.RotationItemList) && g.RotationItemList.length === 32);
            const templateItem = templateDef && items.find(i =>
                String(i?.Source || '').toLowerCase() === 'gacha' &&
                (i.Name === templateDef.PurchasableItem || i.Name === templateDef.Id)
            );
            if (!templateDef || !templateItem) {
                return interaction.reply({ content: '❌ Não achei a roleta modelo (mythic_special_skin_gacha) no shared.json.', ephemeral: true });
            }

            const skinCatalog = new Map((shared.Skins_v4 || []).map(s => [String(s?.SkinID || '').toUpperCase(), s]));
            const requested = [...new Set(String(skinsRaw).split(/[\s,;]+/).map(v => v.trim()).filter(Boolean))];
            if (!requested.length) {
                return interaction.reply({ content: '❌ Informe ao menos uma skin.', ephemeral: true });
            }
            const invalid = requested.filter(id => !skinCatalog.has(id.toUpperCase()));
            if (invalid.length) {
                return interaction.reply({ content: `❌ Skins não encontradas: ${invalid.join(', ')}`, ephemeral: true });
            }
            const skinIds = requested.map(id => skinCatalog.get(id.toUpperCase()).SkinID);

            const slug = String(nome).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
                .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'roleta';
            let wheelId = `roleta_${slug}`;
            let suffix = 1;
            while (gachas.some(g => String(g?.Id || '').toLowerCase() === wheelId) ||
                   items.some(i => String(i?.Name || '').toLowerCase() === wheelId)) {
                wheelId = `roleta_${slug}_${suffix++}`;
            }

            const dropDefs = shared.GeneralSettings?.DropSettings?.DropDefs_v2 || [];
            const rarityNorm = raridade.toLowerCase();
            const dropDef = dropDefs.find(d => String(d?.ID || '').toLowerCase() === rarityNorm);
            const dropGroup = dropDef ? dropDef.ID : (templateItem.rewards?.[0]?.dropGroup || 'mythic');

            const templateRewards = Array.isArray(templateItem.rewards) && templateItem.rewards.length
                ? templateItem.rewards : [{}];
            const rewards = Array.from({ length: 32 }, (_, index) => ({
                ...(templateRewards[index % templateRewards.length] || {}),
                type: 'SKIN',
                typeInfo: skinIds[index % skinIds.length],
                chance: 100 / 32,
                min: 1,
                dropGroup
            }));

            const newDef = {
                ...templateDef,
                Id: wheelId,
                PurchasableItem: wheelId,
                RotationItemList: rewards.map(r => r.typeInfo),
                Version: templateDef.Version || '0.63.2'
            };
            const newItem = {
                ...templateItem,
                Name: wheelId,
                prices: [{ currency: moeda, amount: preco }],
                rewards
            };
            if (Array.isArray(templateItem.Prices)) newItem.Prices = [{ currency: moeda, amount: preco }];

            gachas.push(newDef);
            items.push(newItem);

            const dropSettings = shared.GeneralSettings?.DropSettings;
            if (dropSettings && Array.isArray(dropSettings.Purchases)) {
                const templatePurchase = dropSettings.Purchases.find(p =>
                    String(p?.ID || '').toLowerCase() === String(templateItem.Name || '').toLowerCase());
                dropSettings.Purchases.push({
                    ...(templatePurchase || {}),
                    ID: wheelId,
                    Drops: Array.from({ length: 100 }, () => dropGroup),
                    VisualDrops: rewards.map(r => r.dropGroup)
                });
            }
            const skinDrops = shared.GeneralSettings?.SkinDrops_v2;
            if (skinDrops && Array.isArray(skinDrops.Purchases)) {
                const templateSkinPurchase = skinDrops.Purchases.find(p =>
                    String(p?.ID || '').toLowerCase() === String(templateItem.Name || '').toLowerCase());
                if (templateSkinPurchase) {
                    skinDrops.Purchases.push({
                        ...templateSkinPurchase,
                        ID: wheelId,
                        VisualDrops: rewards.map(r => r.dropGroup)
                    });
                }
            }

            shared._SharedVersion = (Number(shared._SharedVersion) || 17) + 1;
            fs.writeFileSync(sharedPath, JSON.stringify(shared));

            let reloaded = false;
            try {
                const backend = require('./BackendUtils');
                if (typeof backend.reloadSharedData === 'function') {
                    backend.reloadSharedData();
                    reloaded = true;
                }
            } catch (error) {
                console.error('🔴 Falha ao recarregar o shared em memória:', error?.message || error);
            }

            const embed = new EmbedBuilder()
                .setColor('#9B59B6')
                .setTitle('🎡 Roleta adicionada')
                .setDescription([
                    `**Nome:** ${nome}`,
                    `**ID interno:** \`${wheelId}\``,
                    `**Preço:** ${preco} ${moeda}`,
                    `**Raridade:** ${dropGroup}`,
                    `**Skins (${skinIds.length}):** ${skinIds.join(', ')}`,
                    `**Shared:** v${shared._SharedVersion}${reloaded ? ' (aplicado agora)' : ' (reinicie o app para girar)'}`
                ].join('\n').slice(0, 4000));
            return interaction.reply({ embeds: [embed] });
        }

        if (commandName === 'download') {
            const mobLink = interaction.options.getString('mob_link');
            const folderLink = interaction.options.getString('folder_link');
            const dllLink = interaction.options.getString('dll_link');
            const descricao = interaction.options.getString('descricao');
            if (![mobLink, folderLink, dllLink].every(isValidHttpUrl)) {
                return interaction.reply({ content: '❌ Informe três links HTTP ou HTTPS válidos.', ephemeral: true });
            }

            const descricaoPadrao = '⚠️ **Stumble Lizzy - Warning**\n\n**• Melon Loader** v0.7.3 🍉\n**• Stumble Guys** v0.50 🏃\n**• Stumble Lizzy** v1.0.0 ⚙️\n\n📥 **Downloads**';
            const textoDescricao = descricao && descricao.trim()
                ? descricao.replace(/\\n/g, '\n').slice(0, 4096)
                : descricaoPadrao;

            const embed = new EmbedBuilder()
                .setColor('#FFA500')
                .setDescription(textoDescricao);
            const row = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setLabel('Mob Link').setURL(mobLink).setStyle(ButtonStyle.Link).setEmoji('📱'),
                new ButtonBuilder().setLabel('Game Folder').setURL(folderLink).setStyle(ButtonStyle.Link).setEmoji('📁'),
                new ButtonBuilder().setLabel('DLL Pc').setURL(dllLink).setStyle(ButtonStyle.Link).setEmoji('💻')
            );
            return interaction.reply({ embeds: [embed], components: [row] });
        }
    } catch (error) {
        console.error(`🔴 Erro no comando /${commandName}:`, error);
        const message = { content: '❌ Ocorreu um erro ao executar o comando. Confira o console do bot.', ephemeral: true };
        if (interaction.replied || interaction.deferred) await interaction.followUp(message).catch(() => {});
        else await interaction.reply(message).catch(() => {});
    }
});

if (!process.env.DISCORD_TOKEN) {
    console.error('🔴 DISCORD_TOKEN não está configurado no .env!');
} else {
    client.login(process.env.DISCORD_TOKEN).catch(error => console.error('🔴 Erro no login do Discord:', error.message));
}

client.on('error', error => console.error('🔴 Erro do cliente Discord:', error.message));

process.on('SIGINT', async () => {
    try {
        await mongoClient?.close();
        client.destroy();
    } finally {
        process.exit(0);
    }
});
