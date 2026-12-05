const { Client, GatewayIntentBits, EmbedBuilder, REST, Routes, ActivityType, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { MongoClient, ObjectId } = require('mongodb');
require('dotenv').config();

// Initialize Discord Bot
const client = new Client({
    intents: [GatewayIntentBits.Guilds]
});

// Database Setup
const mongoUri = process.env.mongoUri;
const dbName = process.env.DISCORD_MONGO_DB_NAME || "StumbleTrick";
const guildId = process.env.DISCORD_GUILD_ID || "1563377233811214469";
let mongoClient, db, usersCollection, tournamentsCollection, systemCollection;
let isMaintenanceMode = false;

async function connectDB() {
    try {
        mongoClient = new MongoClient(mongoUri);
        await mongoClient.connect();
        db = mongoClient.db(dbName);
        usersCollection = db.collection("Users");
        tournamentsCollection = db.collection("Tournaments");
        systemCollection = db.collection("SystemConfig");
        console.log("🟢 Discord Bot connected to MongoDB!");

        const config = await systemCollection.findOne({ id: "server_status" });
        if (config && config.maintenance) {
            isMaintenanceMode = true;
        }
    } catch (error) {
        console.error("🔴 MongoDB Connection Error:", error);
    }
}

// 1. Define Slash Commands
const commands = [
    { name: 'ping', description: 'Check if the backend engine is running smoothly!' },
    {
        name: 'setnick',
        description: 'Change a player name in the backend',
        options: [
            { name: 'id', description: 'MongoDB ID, numeric ID, or Stumble ID', type: 3, required: true },
            { name: 'nome', description: 'New player name', type: 3, required: true }
        ]
    },
    {
        name: 'stats',
        description: 'Check a player\'s in-game stats',
        options: [{ name: 'username', description: 'The exact username of the player', type: 3, required: true }]
    },
    {
        name: 'claimname',
        description: 'Change your in-game name (Max 3/month, No # or < > allowed)',
        options: [
            { name: 'playerid', description: 'Your current 3-digit ID or Stumble ID', type: 3, required: true },
            { name: 'newname', description: 'Your new clean username', type: 3, required: true }
        ]
    },
    {
        name: 'maintenance',
        description: '🔒 STAFF: Turn Server Maintenance Mode ON or OFF',
        options: [
            {
                name: 'state',
                description: 'Turn maintenance ON to lock the server, OFF to open it',
                type: 3,
                required: true,
                choices: [
                    { name: 'ON (Lock Server)', value: 'on' },
                    { name: 'OFF (Open Server)', value: 'off' }
                ]
            }
        ]
    },
    {
        name: 'resetlimit',
        description: '🔒 STAFF: Reset a player\'s monthly name change limit',
        options: [
            { name: 'playerid', description: 'The 3-digit ID or Stumble ID', type: 3, required: true }
        ]
    },
    {
        name: 'changename',
        description: '🔒 STAFF: Change a player\'s name in the database',
        options: [
            { name: 'playerid', description: 'The 3-digit ID or Stumble ID', type: 3, required: true },
            { name: 'newname', description: 'The brand new name for the player', type: 3, required: true }
        ]
    },
    {
        name: 'ban',
        description: '🔒 STAFF: Ban a player',
        options: [
            { name: 'playerid', description: 'The 3-digit ID or Stumble ID', type: 3, required: true },
            { name: 'reason', description: 'The reason for the ban', type: 3, required: true }
        ]
    },
    {
        name: 'unban',
        description: '🔒 STAFF: Unban a player',
        options: [
            { name: 'playerid', description: 'The 3-digit ID or Stumble ID', type: 3, required: true }
        ]
    },
    {
        name: 'ccname',
        description: 'Claim your PRO, BOSS, or GOAT colored name in-game!',
        options: [
            { name: 'playerid', description: 'Your 3-digit ID or Stumble ID', type: 3, required: true },
            { name: 'newname', description: 'The new username you want to apply the color to', type: 3, required: true }
        ]
    },
    {
        name: 'addtag',
        description: '🔒 STAFF: Add a temporary tag to a player\'s name',
        options: [
            { name: 'playerid', description: 'The 3-digit ID or Stumble ID', type: 3, required: true },
            { name: 'tag', description: 'The tag to add (e.g. [VIP], [DEV])', type: 3, required: true },
            { name: 'days', description: 'How many days until the tag expires', type: 4, required: true }
        ]
    },
    {
        name: 'setstats',
        description: '🔒 STAFF: Change a player\'s crowns, trophies, or gems',
        options: [
            { name: 'playerid', description: 'The 3-digit ID or Stumble ID', type: 3, required: true },
            { name: 'crowns', description: 'Set new crown amount', type: 4, required: false },
            { name: 'trophies', description: 'Set new trophy amount', type: 4, required: false },
            { name: 'gems', description: 'Set new gem amount', type: 4, required: false }
        ]
    },
    {
        name: 'changeid',
        description: 'Change your 3-digit player ID!',
        options: [
            { name: 'currentid', description: 'Your current 3-digit ID or Stumble ID', type: 3, required: true },
            { name: 'newid', description: 'The new 3-digit ID you want (0 - 999)', type: 4, required: true }
        ]
    },
    {
        name: 'download',
        description: '🔒 STAFF: Generate the Game Download Panel',
        options: [
            { name: 'folder_link', description: 'Direct URL to the Game Folder', type: 3, required: true },
            { name: 'dll_link', description: 'Direct URL to the .DLL file', type: 3, required: true },
            { name: 'sg_version', description: 'Stumble Guys version (Default: 0.56)', type: 3, required: false },
            { name: 'ml_version', description: 'Melon Loader version (Default: 0.6.1)', type: 3, required: false },
            { name: 'core_version', description: 'Stumble Hize version (Default: v1.0)', type: 3, required: false }
        ]
    },
    {
        name: 'createtourney',
        description: '🔒 STAFF: Launch a live global tournament',
        options: [
            { name: 'name', description: 'Name of the tournament', type: 3, required: true },
            { name: 'hours', description: 'How many hours will it last?', type: 4, required: true },
            { name: 'fee', description: 'Entry fee in gems (0 for free)', type: 4, required: true },
            { name: 'max_players', description: 'Maximum amount of players', type: 4, required: true }
        ]
    }
];

// 2. Bot Online & Register Commands
client.once('clientReady', async (c) => {
    console.log(`🤖 Bot is online! Logged in as ${c.user.tag}`);
    await connectDB();

    async function updateBotStatus() {
        if (!usersCollection) return;
        try {
            if (isMaintenanceMode) {
                c.user.setActivity(`🚧 MAINTENANCE MODE 🚧`, { type: ActivityType.Watching });
                c.user.setStatus('dnd');
            } else {
                const totalPlayers = await usersCollection.countDocuments();
                c.user.setActivity(`${totalPlayers} Players in Database`, { type: ActivityType.Watching });
                c.user.setStatus('online');
            }
        } catch (error) {
            console.error("🔴 Failed to update bot status:", error);
        }
    }

    updateBotStatus();
    setInterval(updateBotStatus, 2 * 60 * 1000);

    try {
        console.log('⏳ Registering slash (/) commands...');
        const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
        await rest.put(Routes.applicationCommands(c.user.id), { body: commands });
        console.log('<:checkmarkyes:1563377233811214469> Successfully registered global slash (/) commands!');
        if (guildId) {
            try {
                await rest.put(Routes.applicationGuildCommands(c.user.id, guildId), { body: [] });
                console.log(`🧹 Cleared guild-specific slash commands in ${guildId} to avoid duplicates.`);
            } catch (guildError) {
                console.error('🔴 Could not clear guild-specific commands:', guildError);
            }
        }
    } catch (error) {
        console.error('🔴 Error registering commands:', error);
    }
});

// 3. Listen for and Execute Slash Commands
client.on('interactionCreate', async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    const { commandName } = interaction;

    if (!interaction.member) {
        return interaction.reply({ content: '<:checkmarkno:1563377233811214469> You must use this command inside the Discord server!', ephemeral: true });
    }

    const isStaff = interaction.member.permissions.has('Administrator') || interaction.member.roles.cache.some(r => r.name.toLowerCase() === 'perms');

    // --- SETNICK COMMAND (kept from the existing nick bot) ---
    if (commandName === 'setnick') {
        if (!isStaff) return interaction.reply({ content: '<:checkmarkno:1563377233811214469> **Access Denied:** You need the **perms** role to use this command!', ephemeral: true });
        const playerId = interaction.options.getString('id');
        const newName = interaction.options.getString('nome');
        try {
            const queries = [];
            if (ObjectId.isValid(playerId)) queries.push({ _id: new ObjectId(playerId) });
            if (/^\d+$/.test(playerId)) queries.push({ id: Number(playerId) });
            queries.push({ stumbleId: playerId });
            const query = queries.length === 1 ? queries[0] : { $or: queries };
            const user = await usersCollection.findOne(query);
            if (!user) return interaction.reply({ content: `<:checkmarkno:1563377233811214469> **Error:** Could not find player ID **${playerId}** in the database.`, ephemeral: true });
            const duplicate = await usersCollection.findOne({ username: newName, _id: { $ne: user._id } });
            if (duplicate) return interaction.reply({ content: '<:checkmarkno:1563377233811214469> **Error:** That username is already being used by another player.', ephemeral: true });
            const oldName = user.username;
            await usersCollection.updateOne(
                { _id: user._id },
                {
                    $set: { username: newName, "userProfile.userName": newName },
                    $push: { oldNames: { name: oldName, changedAt: new Date() } }
                }
            );
            return interaction.reply({ content: `<:checkmarkyes:1563377233811214469> **Username Updated:** ${oldName} → ${newName}`, ephemeral: true });
        } catch (error) {
            console.error(error);
            return interaction.reply({ content: '⚠️ Database error while updating the username.', ephemeral: true });
        }
    }


    // --- PING COMMAND ---
    if (commandName === 'ping') {
        const pingEmbed = new EmbedBuilder()
            .setColor('#0099ff')
            .setTitle('<:settings:1577770167239184617> SYSTEM PING (PC)')
            .setDescription(
                `**Network Status 🛰️**\n• \`Backend is running smoothly\`\n\n` +
                `**Latency ⏱️**\n• \`${client.ws.ping}ms\`\n\n` +
                `**Discord <:discord:1577768879969796297>**\n• \`@${interaction.user.username}\`\n\n` +
                `**Status <:leaderboard:1577770393467490376>**\n• <:checkmarkyes:1563377233811214469> \`Online & Synced\``
            )
            .setFooter({ text: 'Stumble Trick • PC System' })
            .setTimestamp();
        await interaction.reply({ embeds: [pingEmbed] });
    }

    // --- MAINTENANCE COMMAND (Staff Only) ---
    if (commandName === 'maintenance') {
        if (!isStaff) return interaction.reply({ content: '<:checkmarkno:1563377233811214469> **Access Denied:** You need the **perms** role to use this command!', ephemeral: true });

        const state = interaction.options.getString('state');
        const turningOn = state === 'on';

        try {
            await systemCollection.updateOne(
                { id: "server_status" },
                { $set: { maintenance: turningOn, lastUpdatedBy: interaction.user.id, lastUpdatedAt: new Date() } },
                { upsert: true }
            );

            isMaintenanceMode = turningOn;

            if (turningOn) {
                client.user.setActivity(`🚧 MAINTENANCE MODE 🚧`, { type: ActivityType.Watching });
                client.user.setStatus('dnd');
            } else {
                const totalPlayers = await usersCollection.countDocuments();
                client.user.setActivity(`${totalPlayers} Players in Database`, { type: ActivityType.Watching });
                client.user.setStatus('online');
            }

            const logEmbed = new EmbedBuilder()
                .setColor(turningOn ? '#ff0000' : '#00ff00')
                .setTitle(`🚨 SERVER MAINTENANCE (PC)`)
                .setDescription(
                    `**Maintenance Mode 🚧**\n• \`${turningOn ? 'LOCKED (ON)' : 'OPEN (OFF)'}\`\n\n` +
                    `**Admin Discord <:discord:1577768879969796297>**\n• \`@${interaction.user.username}\`\n\n` +
                    `**Status <:leaderboard:1577770393467490376>**\n• ${turningOn ? '<:checkmarkno:1577769874216845333> `Backend Rejecting Logins`' : '<:checkmarkyes:1577768917651300362> `Backend Accepting Logins`'}`
                )
                .setFooter({ text: 'Stumble Trick • PC Staff System' })
                .setTimestamp();

            await interaction.reply({ embeds: [logEmbed] });
        } catch (error) {
            console.error(error);
            await interaction.reply({ content: '⚠️ Database error while updating maintenance mode.', ephemeral: true });
        }
    }

    // --- CLAIMNAME COMMAND ---
    if (commandName === 'claimname') {
        const playerId = interaction.options.getString('playerid');
        const newName = interaction.options.getString('newname');

        if (newName.includes('#') || newName.includes('<') || newName.includes('>')) {
            return interaction.reply({ content: '<:checkmarkno:1563377233811214469> **Error:** You cannot use `#`, `<`, or `>` symbols in your new name!', ephemeral: true });
        }

        try {
            const user = await usersCollection.findOne({ $or: [{ stumbleId: playerId }, { id: parseInt(playerId) || -1 }] });
            if (!user) return interaction.reply({ content: `<:checkmarkno:1563377233811214469> **Error:** Could not find player ID **${playerId}** in the database.`, ephemeral: true });

            const oldName = user.username;
            const now = new Date();
            const currentMonth = now.getMonth();
            const currentYear = now.getFullYear();

            let limitData = user.nameChangeData || { count: 0, month: currentMonth, year: currentYear };

            if (limitData.month !== currentMonth || limitData.year !== currentYear) {
                limitData = { count: 0, month: currentMonth, year: currentYear };
            }

            if (limitData.count >= 3) {
                return interaction.reply({ content: '<:checkmarkno:1563377233811214469> **Limit Reached:** You have used all 3 name changes for this month. Please try again next month or ask an Admin to reset your limit!', ephemeral: true });
            }

            limitData.count += 1;
            const remaining = 3 - limitData.count;

            await usersCollection.updateOne(
                { _id: user._id },
                {
                    $set: { username: newName, "userProfile.userName": newName, nameChangeData: limitData },
                    $push: { oldNames: { name: oldName, changedAt: new Date() } }
                }
            );

            const logEmbed = new EmbedBuilder()
                .setColor('#0099ff')
                .setTitle('<:settings:1577770167239184617> USERNAME UPDATED (PC)')
                .setDescription(
                    `**Previous Name <:news:1577769068294053908>**\n• \`${oldName.replace(/<[^>]*>/g, '')}\`\n\n` +
                    `**New Name <:news:1577769068294053908>**\n• \`${newName}\`\n\n` +
                    `**UserId <:id:1577770610929700925>**\n• \`${user.id || playerId}\`\n\n` +
                    `**Discord <:discord:1577768879969796297>**\n• \`@${interaction.user.username}\`\n\n` +
                    `**Changes Available <:leaderboard:1577770393467490376>**\n• \`${remaining} remaining\`\n\n` +
                    `**Status <:leaderboard:1577770393467490376>**\n• <:checkmarkyes:1577768917651300362> \`Database Synced\``
                )
                .setFooter({ text: 'Stumble Trick • PC Name System' })
                .setTimestamp();

            await interaction.reply({ embeds: [logEmbed] });
        } catch (error) {
            console.error(error);
            await interaction.reply({ content: '⚠️ Database check error.', ephemeral: true });
        }
    }

    // --- RESET LIMIT COMMAND (Staff Only) ---
    if (commandName === 'resetlimit') {
        if (!isStaff) return interaction.reply({ content: '<:checkmarkno:1563377233811214469> **Access Denied:** You need the **perms** role to use this command!', ephemeral: true });
        const playerId = interaction.options.getString('playerid');
        try {
            const user = await usersCollection.findOne({ $or: [{ stumbleId: playerId }, { id: parseInt(playerId) || -1 }] });
            if (!user) return interaction.reply(`<:checkmarkno:1563377233811214469> **Error:** Could not find player ID **${playerId}**.`);

            const now = new Date();
            const resetData = { count: 0, month: now.getMonth(), year: now.getFullYear() };

            await usersCollection.updateOne({ _id: user._id }, { $set: { nameChangeData: resetData } });

            const logEmbed = new EmbedBuilder()
                .setColor('#00ff00')
                .setTitle('♻️ LIMIT RESET (PC)')
                .setDescription(
                    `**Player Name <:news:1577769068294053908>**\n• \`${user.username.replace(/<[^>]*>/g, '')}\`\n\n` +
                    `**UserId <:id:1577770610929700925>**\n• \`${user.id || playerId}\`\n\n` +
                    `**Admin Discord <:discord:1577768879969796297>**\n• \`@${interaction.user.username}\`\n\n` +
                    `**Status <:leaderboard:1577770393467490376>**\n• <:checkmarkyes:1577768917651300362> \`Monthly limit reset to 3\``
                )
                .setFooter({ text: 'Stumble Hize • PC Staff System' })
                .setTimestamp();
            await interaction.reply({ embeds: [logEmbed] });
        } catch (error) {
            console.error(error);
            await interaction.reply({ content: '⚠️ Database error.', ephemeral: true });
        }
    }

    // --- CHANGENAME COMMAND (Staff) ---
    if (commandName === 'changename') {
        if (!isStaff) return interaction.reply({ content: '<:checkmarkno:1577769874216845333> **Access Denied:** You need the **perms** role to use this command!', ephemeral: true });
        const playerId = interaction.options.getString('playerid');
        const newName = interaction.options.getString('newname');
        try {
            const user = await usersCollection.findOne({ $or: [{ stumbleId: playerId }, { id: parseInt(playerId) || -1 }] });
            if (!user) return interaction.reply(`<:checkmarkno:1577769874216845333> **Error:** Could not find player ID **${playerId}**.`);

            const oldName = user.username;
            await usersCollection.updateOne(
                { _id: user._id },
                {
                    $set: { username: newName, "userProfile.userName": newName },
                    $push: { oldNames: { name: oldName, changedAt: new Date() } }
                }
            );

            const logEmbed = new EmbedBuilder()
                .setColor('#0099ff')
                .setTitle('<:settings:1577770167239184617> STAFF: USERNAME UPDATED (PC)')
                .setDescription(
                    `**Previous Name <:news:1577769068294053908>**\n• \`${oldName.replace(/<[^>]*>/g, '')}\`\n\n` +
                    `**New Name <:news:1577769068294053908>**\n• \`${newName}\`\n\n` +
                    `**UserId <:id:1577770610929700925>**\n• \`${user.id || playerId}\`\n\n` +
                    `**Admin Discord <:discord:1577768879969796297>**\n• \`@${interaction.user.username}\`\n\n` +
                    `**Status <:leaderboard:1577770393467490376>**\n• <:checkmarkyes:1577768917651300362> \`Database Synced (Forced)\``
                )
                .setFooter({ text: 'Stumble Trick • PC Staff System' })
                .setTimestamp();
            await interaction.reply({ embeds: [logEmbed] });
        } catch (error) {
            console.error(error);
            await interaction.reply({ content: '⚠️ Database error.', ephemeral: true });
        }
    }

    // --- CCNAME COMMAND ---
    if (commandName === 'ccname') {
        const playerId = interaction.options.getString('playerid');
        const requestedName = interaction.options.getString('newname');
        const memberRoles = interaction.member.roles.cache;
        let roleTag = "", mainColor = "";

        if (requestedName.includes('#') || requestedName.includes('<') || requestedName.includes('>')) {
            return interaction.reply({ content: '<:checkmarkno:1563377233811214469> **Error:** You cannot use `#`, `<`, or `>` symbols in your name!', ephemeral: true });
        }

        if (memberRoles.some(r => r.name.toLowerCase() === 'goat')) { roleTag = "GOAT"; mainColor = "cyan"; }
        else if (memberRoles.some(r => r.name.toLowerCase() === 'boss')) { roleTag = "BOSS"; mainColor = "orange"; }
        else if (memberRoles.some(r => r.name.toLowerCase() === 'pro')) { roleTag = "PRO"; mainColor = "blue"; }
        else { return interaction.reply({ content: '<:checkmarkno:1577769874216845333> **Access Denied:** You must have the **PRO**, **BOSS**, or **GOAT** Discord role to claim a colored name!', ephemeral: true }); }

        try {
            const user = await usersCollection.findOne({ $or: [{ stumbleId: playerId }, { id: parseInt(playerId) || -1 }] });
            if (!user) return interaction.reply({ content: `<:checkmarkno:1563377233811214469> **Error:** Could not find player ID **${playerId}**.`, ephemeral: true });

            let newNameWithColors = "";
            if (roleTag === "GOAT") {
                newNameWithColors = `<#00FFFF>${requestedName}<color=yellow><sup>GOAT`;
            } else {
                newNameWithColors = `<color=${mainColor}>${requestedName}<color=yellow><sup>${roleTag}`;
            }

            const oldName = user.username;
            await usersCollection.updateOne({ _id: user._id }, {
                $set: { username: newNameWithColors, "userProfile.userName": newNameWithColors },
                $push: { oldNames: { name: oldName, changedAt: new Date() } }
            });

            const logEmbed = new EmbedBuilder()
                .setColor('#0099ff')
                .setTitle('🎨 COLOR CLAIMED (PC)')
                .setDescription(
                    `**Previous Name <:news:1577769068294053908>**\n• \`${oldName.replace(/<[^>]*>/g, '')}\`\n\n` +
                    `**New Name <:news:1577769068294053908>**\n• \`${requestedName} [${roleTag}]\`\n\n` +
                    `**UserId <:id:1577770610929700925>**\n• \`${user.id || playerId}\`\n\n` +
                    `**Discord <:discord:1577768879969796297>**\n• \`@${interaction.user.username}\`\n\n` +
                    `**Status <:leaderboard:1577770393467490376>**\n• <:checkmarkyes:1577768917651300362> \`Custom Color Applied\``
                )
                .setFooter({ text: 'Stumble Trick • PC Name System' })
                .setTimestamp();
            await interaction.reply({ embeds: [logEmbed] });
        } catch (error) {
            console.error(error);
            await interaction.reply({ content: '⚠️ Database error.', ephemeral: true });
        }
    }

    // --- BAN COMMAND (Staff) ---
    if (commandName === 'ban') {
        if (!isStaff) return interaction.reply({ content: '<:checkmarkno:1563377233811214469> **Access Denied:** You need the **perms** role to use this command!', ephemeral: true });
        const playerId = interaction.options.getString('playerid');
        const reason = interaction.options.getString('reason');
        try {
            const user = await usersCollection.findOne({ $or: [{ stumbleId: playerId }, { id: parseInt(playerId) || -1 }] });
            if (!user) return interaction.reply(`<:checkmarkno:1563377233811214469> **Error:** Could not find player ID **${playerId}**.`);
            await usersCollection.updateOne({ _id: user._id }, { $set: { isBanned: true, banReason: reason } });

            const logEmbed = new EmbedBuilder()
                .setColor('#ff0000')
                .setTitle('🔨 PLAYER BANNED (PC)')
                .setDescription(
                    `**Player Name <:news:1577769068294053908>**\n• \`${user.username.replace(/<[^>]*>/g, '')}\`\n\n` +
                    `**Reason ⚠️**\n• \`${reason}\`\n\n` +
                    `**UserId <:id:1577770610929700925>**\n• \`${user.id || playerId}\`\n\n` +
                    `**Admin Discord <:discord:1577768879969796297>**\n• \`@${interaction.user.username}\`\n\n` +
                    `**Status <:leaderboard:1577770393467490376>**\n• <:checkmarkno:1577769874216845333> \`Access Revoked\``
                )
                .setFooter({ text: 'Stumble Trick • PC Staff System' })
                .setTimestamp();
            await interaction.reply({ embeds: [logEmbed] });
        } catch (error) { console.error(error); await interaction.reply({ content: '⚠️ Database error.', ephemeral: true }); }
    }

    // --- UNBAN COMMAND (Staff) ---
    if (commandName === 'unban') {
        if (!isStaff) return interaction.reply({ content: '<:checkmarkno:1563377233811214469> **Access Denied:** You need the **perms** role to use this command!', ephemeral: true });
        const playerId = interaction.options.getString('playerid');
        try {
            const user = await usersCollection.findOne({ $or: [{ stumbleId: playerId }, { id: parseInt(playerId) || -1 }] });
            if (!user) return interaction.reply(`<:checkmarkno:1563377233811214469> **Error:** Could not find player ID **${playerId}**.`);
            await usersCollection.updateOne({ _id: user._id }, { $set: { isBanned: false }, $unset: { banReason: "" } });

            const logEmbed = new EmbedBuilder()
                .setColor('#00ff00')
                .setTitle('🔓 PLAYER UNBANNED (PC)')
                .setDescription(
                    `**Player Name <:news:1577769068294053908>**\n• \`${user.username.replace(/<[^>]*>/g, '')}\`\n\n` +
                    `**UserId <:id:1577770610929700925>**\n• \`${user.id || playerId}\`\n\n` +
                    `**Admin Discord <:discord:1577768879969796297>**\n• \`@${interaction.user.username}\`\n\n` +
                    `**Status <:leaderboard:1577770393467490376>**\n• <:checkmarkyes:1577768917651300362> \`Access Restored\``
                )
                .setFooter({ text: 'Stumble Hize • PC Staff System' })
                .setTimestamp();
            await interaction.reply({ embeds: [logEmbed] });
        } catch (error) { console.error(error); await interaction.reply({ content: '⚠️ Database error.', ephemeral: true }); }
    }

    // --- SET STATS COMMAND (Staff) ---
    if (commandName === 'setstats') {
        if (!isStaff) return interaction.reply({ content: '<:checkmarkno:1563377233811214469> **Access Denied:** You need the **perms** role to use this command!', ephemeral: true });
        const playerId = interaction.options.getString('playerid');
        const crowns = interaction.options.getInteger('crowns');
        const trophies = interaction.options.getInteger('trophies');
        const gems = interaction.options.getInteger('gems');
        try {
            const user = await usersCollection.findOne({ $or: [{ stumbleId: playerId }, { id: parseInt(playerId) || -1 }] });
            if (!user) return interaction.reply(`<:checkmarkno:1563377233811214469> **Error:** Could not find player ID **${playerId}**.`);
            const updates = {}; let statsText = "";
            if (crowns !== null) { updates.crowns = crowns; statsText += `• <:crowns:1577769009380860098> Crowns: \`${crowns}\`\n`; }
            if (trophies !== null) { updates.skillRating = trophies; statsText += `• <:trophy:1577770089120276671> Trophies: \`${trophies}\`\n`; }
            if (gems !== null) {
                let balances = user.balances || [];
                let gemIndex = balances.findIndex(b => b.name === 'gems');
                if (gemIndex !== -1) balances[gemIndex].amount = gems; else balances.push({ name: 'gems', amount: gems });
                updates.balances = balances; statsText += `• <:gems:1577768609545977936> Gems: \`${gems}\`\n`;
            }
            if (Object.keys(updates).length === 0) return interaction.reply({ content: '⚠️ You didn\'t provide any stats to change!', ephemeral: true });
            await usersCollection.updateOne({ _id: user._id }, { $set: updates });

            const logEmbed = new EmbedBuilder()
                .setColor('#0099ff')
                .setTitle('<:settings:1577770167239184617> STATS UPDATED (PC)')
                .setDescription(
                    `**Player Name <:news:1577769068294053908>**\n• \`${user.username.replace(/<[^>]*>/g, '')}\`\n\n` +
                    `**Updated Stats <:gems:1577768609545977936>**\n${statsText}\n` +
                    `**UserId <:id:1577770610929700925>**\n• \`${user.id || playerId}\`\n\n` +
                    `**Admin Discord <:discord:1577768879969796297>**\n• \`@${interaction.user.username}\`\n\n` +
                    `**Status <:leaderboard:1577770393467490376>**\n• <:checkmarkyes:1577768917651300362> \`Database Synced\``
                )
                .setFooter({ text: 'Stumble Trick • PC Staff System' })
                .setTimestamp();
            await interaction.reply({ embeds: [logEmbed] });
        } catch (error) { console.error(error); await interaction.reply({ content: '⚠️ Database error.', ephemeral: true }); }
    }

    // --- ADD TAG COMMAND (Staff) ---
    if (commandName === 'addtag') {
        if (!isStaff) return interaction.reply({ content: '<:checkmarkno:1577769874216845333> **Access Denied:** You need the **perms** role to use this command!', ephemeral: true });
        const playerId = interaction.options.getString('playerid');
        const tag = interaction.options.getString('tag');
        const days = interaction.options.getInteger('days');
        try {
            const user = await usersCollection.findOne({ $or: [{ stumbleId: playerId }, { id: parseInt(playerId) || -1 }] });
            if (!user) return interaction.reply(`<:checkmarkno:1577769874216845333> **Error:** Could not find player ID **${playerId}**.`);
            const originalName = user.username;
            const newNameWithTag = `${tag} ${originalName}`;
            const expirationDate = new Date(); expirationDate.setDate(expirationDate.getDate() + days);
            await usersCollection.updateOne({ _id: user._id }, {
                $set: { username: newNameWithTag, "userProfile.userName": newNameWithTag, tempTag: { originalName: originalName, expiresAt: expirationDate } }
            });

            const logEmbed = new EmbedBuilder()
                .setColor('#0099ff')
                .setTitle('🏷️ TAG ADDED (PC)')
                .setDescription(
                    `**New Name <:news:1577769068294053908>**\n• \`${newNameWithTag}\`\n\n` +
                    `**Duration ⏱️**\n• \`Expires in ${days} days\`\n\n` +
                    `**UserId <:id:1577770610929700925>**\n• \`${user.id || playerId}\`\n\n` +
                    `**Admin Discord <:discord:1577768879969796297>**\n• \`@${interaction.user.username}\`\n\n` +
                    `**Status <:leaderboard:1577770393467490376>**\n• <:checkmarkyes:1577768917651300362> \`Database Synced\``
                )
                .setFooter({ text: 'Stumble Trick • PC Staff System' })
                .setTimestamp();
            await interaction.reply({ embeds: [logEmbed] });
        } catch (error) { console.error(error); await interaction.reply({ content: '⚠️ Database error.', ephemeral: true }); }
    }

    // --- CHANGE ID COMMAND ---
    if (commandName === 'changeid') {
        const currentId = interaction.options.getString('currentid');
        const newId = interaction.options.getInteger('newid');
        if (newId < 0 || newId > 999) return interaction.reply({ content: '⚠️ The new ID must be a number between **0 and 999**.', ephemeral: true });
        try {
            const existingUser = await usersCollection.findOne({ id: newId });
            if (existingUser) return interaction.reply({ content: `<:checkmarkno:1563377233811214469> **Error:** The ID **${newId}** is already taken by another player! Try a different number.`, ephemeral: true });
            const user = await usersCollection.findOne({ $or: [{ stumbleId: currentId }, { id: parseInt(currentId) || -1 }] });
            if (!user) return interaction.reply({ content: `<:checkmarkno:1563377233811214469> **Error:** Could not find your current player ID **${currentId}**.`, ephemeral: true });
            const oldId = user.id;
            await usersCollection.updateOne({ _id: user._id }, { $set: { id: newId } });

            const logEmbed = new EmbedBuilder()
                .setColor('#0099ff')
                .setTitle('<:settings:1577770167239184617> ID UPDATED (PC)')
                .setDescription(
                    `**Old ID <:id:1577770610929700925>**\n• \`${oldId}\`\n\n` +
                    `**New ID <:id:1577770610929700925>**\n• \`${newId}\`\n\n` +
                    `**Player Name <:id:1577770610929700925>**\n• \`${user.username.replace(/<[^>]*>/g, '')}\`\n\n` +
                    `**Discord <:discord:1577768879969796297>**\n• \`@${interaction.user.username}\`\n\n` +
                    `**Status <:leaderboard:1577770393467490376>**\n• <:checkmarkyes:1577768917651300362> \`Database Synced\``
                )
                .setFooter({ text: 'Stumble Trick • PC System' })
                .setTimestamp();
            await interaction.reply({ embeds: [logEmbed] });
        } catch (error) { console.error(error); await interaction.reply({ content: '⚠️ Database error.', ephemeral: true }); }
    }

    // --- STATS COMMAND ---
    if (commandName === 'stats') {
        const username = interaction.options.getString('username');
        try {
            const user = await usersCollection.findOne({ username: new RegExp(`^${username}$`, 'i') });
            if (!user) return interaction.reply(`<:checkmarkno:1563377233811214469> Could not find a player named **${username}**.`);
            const crowns = user.crowns || 0;
            const trophies = user.skillRating || 0;
            const gemBalance = user.balances?.find(b => b.name === 'gems');
            const gems = gemBalance ? gemBalance.amount : 0;

            const statsEmbed = new EmbedBuilder()
                .setColor('#0099ff')
                .setTitle(`<:leaderboard:1577770393467490376> PLAYER STATS (PC)`)
                .setDescription(
                    `**Player Name <:news:1577769068294053908>**\n• \`${user.username.replace(/<[^>]*>/g, '')}\`\n\n` +
                    `**Stats <:gems:1577768609545977936>**\n• <:crowns:1577769009380860098> Crowns: \`${crowns}\`\n• <:trophy:1577770089120276671> Trophies: \`${trophies}\`\n• <:gems:1577768609545977936> Gems: \`${gems}\`\n\n` +
                    `**UserId (Stumble/3-Digit) <:id:1577770610929700925>**\n• \`${user.stumbleId || 'Unknown'} / ${user.id ? user.id : 'Unknown'}\`\n\n` +
                    `**Discord <:discord:1577768879969796297>**\n• \`@${interaction.user.username}\`\n\n` +
                    `**Status <:leaderboard:1577770393467490376>**\n• <:checkmarkyes:1577768917651300362> \`Data Fetched Successfully\``
                )
                .setFooter({ text: 'Stumble Hize • PC System' })
                .setTimestamp();
            await interaction.reply({ embeds: [statsEmbed] });
        } catch (error) { console.error(error); await interaction.reply({ content: '⚠️ Database error.', ephemeral: true }); }
    }

    // --- CREATETOURNEY COMMAND (Staff) ---
    if (commandName === 'createtourney') {
        if (!isStaff) return interaction.reply({ content: '<:checkmarkno:1563377233811214469> **Access Denied:** You need the **perms** role to use this command!', ephemeral: true });
        const name = interaction.options.getString('name');
        const hours = interaction.options.getInteger('hours');
        const fee = interaction.options.getInteger('fee');
        const maxPlayers = interaction.options.getInteger('max_players');
        try {
            const now = new Date(); const endDate = new Date(now.getTime() + (hours * 60 * 60 * 1000)); const tourneyId = "T_" + Date.now();
            const newTournament = { id: tourneyId, name: name, entryFee: fee, maxPlayers: maxPlayers, currentPlayers: 0, startDate: now, endDate: endDate, startTime: now, endTime: endDate, description: name, createdAt: now, updatedAt: now, regions: ["US", "EU", "SA", "AS", "IN"], isActive: true, rewards: [{ rankMin: 1, rankMax: 1, type: "CURRENCY", typeInfo: "gems", amount: 10000 }, { rankMin: 2, rankMax: 10, type: "CURRENCY", typeInfo: "gems", amount: 1000 }, { rankMin: 11, rankMax: 50, type: "CURRENCY", typeInfo: "tokens", amount: 50 }] };
            await tournamentsCollection.insertOne(newTournament);

            const tourneyEmbed = new EmbedBuilder()
                .setColor('#0099ff')
                .setTitle(`<:trophy:1577770089120276671> TOURNAMENT LAUNCHED (PC)`)
                .setDescription(
                    `**Name <:news:1577769068294053908>**\n• \`${name}\`\n\n` +
                    `**Details 🎮**\n• <:gems:1577768609545977936> Fee: \`${fee} Gems\`\n• Max Players: \`${maxPlayers}\`\n• Duration: \`${hours} Hours\`\n\n` +
                    `**Regions 🌎**\n• \`Global (All)\`\n\n` +
                    `**Admin Discord <:discord:1577768879969796297>**\n• \`@${interaction.user.username}\`\n\n` +
                    `**Status <:leaderboard:1577770393467490376>**\n• <:checkmarkyes:1577768917651300362> \`Database Synced\``
                )
                .setFooter({ text: 'Stumble Hize • PC Staff System' })
                .setTimestamp();
            await interaction.reply({ embeds: [tourneyEmbed] });
        } catch (error) { console.error(error); await interaction.reply({ content: '⚠️ Database error while creating the tournament.', ephemeral: true }); }
    }

    // --- DOWNLOAD COMMAND (Staff) ---
    if (commandName === 'download') {
        if (!isStaff) return interaction.reply({ content: '<:checkmarkno:1563377233811214469> **Access Denied:** You need the **perms** role to use this command!', ephemeral: true });
        const folderLinkInput = interaction.options.getString('folder_link');
        const dllLinkInput = interaction.options.getString('dll_link');
        const sgVersion = interaction.options.getString('sg_version') || '0.56';
        const mlVersion = interaction.options.getString('ml_version') || '0.6.1';
        const coreVersion = interaction.options.getString('core_version') || 'v1.0';
        const isValidUrl = urlString => { try { return Boolean(new URL(urlString)); } catch(e){ return false; } }
        const finalFolderLink = isValidUrl(folderLinkInput) ? folderLinkInput : 'https://discord.com';
        const finalDllLink = isValidUrl(dllLinkInput) ? dllLinkInput : 'https://discord.com';

        const embed = new EmbedBuilder().setColor('#FFA500').setDescription(`⚠️ **Stumble Hize - Warning**\n➔ We value your safety, so only download files from the official **Stumble Hize** server.\n\nWhen You download Stumble Hize you automatically download these apps:\n\n**• Melon Loader** v${mlVersion} 🍉 **(Only PC)**\n➔ Open-Source loader used to inject C# mods into Unity Il2cpp games.\n\n**• Stumble Guys** v${sgVersion} 🏃\n\n**• Stumble Hize** ${coreVersion} <:settings:1577770167239184617>\n➔ Custom modification of Stumble Guys focused on delivering a **Hize** of new features, enhanced gameplay and exclusive content.\n\n━━━━━━━━━━━━━━━━━━━━━━\n💻 **Stumble Hize - Windows (PC) Download**\n\n**• Game Folder (Required)**\n➔ Stumble Guys Folder including **MelonLoader** 🍉 and StumbleHize <:settings:1577770167239184617>.\n\n**• Stumble Hize .dll**\n➔ A Dll is required because it provides essential libraries and functions necessary for the application to execute correctly.`);
        const folderButton = new ButtonBuilder().setLabel('Game Folder ( Download Here )').setURL(finalFolderLink).setStyle(ButtonStyle.Link).setEmoji('🔗');
        const dllButton = new ButtonBuilder().setLabel('.DLL ( Download Here )').setURL(finalDllLink).setStyle(ButtonStyle.Link).setEmoji('🔗');
        const row = new ActionRowBuilder().addComponents(folderButton, dllButton);
        await interaction.reply({ embeds: [embed], components: [row] });
    }
});

async function startDiscordNickBot() {
    if (!process.env.DISCORD_TOKEN) throw new Error("DISCORD_TOKEN is missing!");
    try {
        return await client.login(process.env.DISCORD_TOKEN);
    } catch (error) {
        client.destroy();
        if (mongoClient) await mongoClient.close().catch(() => {});
        throw error;
    }
}

async function shutdown(signal) {
    console.log(`[Discord] Received ${signal}; shutting down.`);
    client.destroy();
    if (mongoClient) await mongoClient.close().catch(() => {});
    process.exit(0);
}

module.exports = { startDiscordNickBot };

if (require.main === module) {
    process.once("SIGINT", () => shutdown("SIGINT"));
    process.once("SIGTERM", () => shutdown("SIGTERM"));
    startDiscordNickBot().catch(async (error) => {
        console.error("🔴 Discord bot startup failed:", error);
        if (mongoClient) await mongoClient.close().catch(() => {});
        process.exit(1);
    });
}


