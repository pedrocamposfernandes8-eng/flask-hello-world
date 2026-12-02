"use strict";

require("dotenv").config();

const {
  Client,
  GatewayIntentBits,
  PermissionFlagsBits,
  REST,
  Routes,
  SlashCommandBuilder
} = require("discord.js");
const { MongoClient } = require("mongodb");

const DEFAULT_APPLICATION_ID = "1577701577454788640";
const DEFAULT_GUILD_ID = "1563377233811214469";
const DATABASE_NAME = process.env.MONGO_DB_NAME || "StumbleCash56";
const USERS_COLLECTION = process.env.MONGO_USERS_COLLECTION || "Users";
const COMMAND_NAME = "setninck";

function getRequiredEnv(name, fallback) {
  const value = process.env[name] || fallback;
  if (!value || !String(value).trim()) {
    throw new Error(`Está faltando configurar ${name} no ambiente.`);
  }
  return String(value).trim();
}

function buildCommand() {
  return new SlashCommandBuilder()
    .setName(COMMAND_NAME)
    .setDescription("Altera o nome de um jogador no jogo pelo ID")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addIntegerOption(option =>
      option
        .setName("id")
        .setDescription("ID numérico do jogador dentro do jogo")
        .setRequired(true)
        .setMinValue(0)
    )
    .addStringOption(option =>
      option
        .setName("name")
        .setDescription("Novo nome do jogador (3 a 15 caracteres)")
        .setRequired(true)
        .setMinLength(3)
        .setMaxLength(15)
    );
}

function validateNewName(name) {
  const trimmed = String(name || "").trim();
  if (trimmed.length < 3 || trimmed.length > 15) {
    throw new Error("O nome precisa ter de 3 a 15 caracteres.");
  }
  // O backend do jogo valida nomes com este mesmo conjunto de caracteres.
  if (!/^[a-zA-Z0-9_ ]+$/.test(trimmed)) {
    throw new Error("Use somente letras sem acento, números, espaços e _.");
  }
  return trimmed;
}

async function setPlayerName(users, playerId, requestedName) {
  if (!Number.isSafeInteger(playerId) || playerId < 0) {
    throw new Error("O ID precisa ser um número inteiro válido.");
  }

  const name = validateNewName(requestedName);
  const matches = await users.find({ id: playerId }).limit(2).toArray();

  if (matches.length === 0) {
    throw new Error(`Não encontrei jogador com ID ${playerId}.`);
  }
  if (matches.length > 1) {
    throw new Error(`O ID ${playerId} corresponde a mais de um jogador; não alterei nenhum nome. Use um ID único.`);
  }

  const player = matches[0];
  const duplicate = await users.findOne({
    username: name,
    _id: { $ne: player._id }
  });
  if (duplicate) {
    throw new Error("Esse nome já está sendo usado por outro jogador.");
  }

  const result = await users.updateOne(
    { _id: player._id },
    {
      $set: {
        username: name,
        "userProfile.userName": name
      }
    }
  );

  if (result.matchedCount !== 1) {
    throw new Error("O jogador não foi atualizado. Tente novamente.");
  }

  return { id: playerId, previousName: player.username || "(sem nome)", name };
}

async function registerGuildCommand(rest, applicationId, guildId) {
  const command = buildCommand().toJSON();
  const route = Routes.applicationGuildCommands(applicationId, guildId);
  const existingCommands = await rest.get(route);
  const existing = existingCommands.find(item => item.name === COMMAND_NAME);

  if (existing) {
    await rest.patch(Routes.applicationGuildCommand(applicationId, guildId, existing.id), {
      body: command
    });
  } else {
    await rest.post(route, { body: command });
  }
}

async function startBot() {
  const token = getRequiredEnv("DISCORD_TOKEN");
  const applicationId = getRequiredEnv("DISCORD_APPLICATION_ID", DEFAULT_APPLICATION_ID);
  const guildId = getRequiredEnv("DISCORD_GUILD_ID", DEFAULT_GUILD_ID);
  const mongoUri = process.env.MONGODB_URI || process.env.mongoUri;

  if (!mongoUri) {
    throw new Error("Configure MONGODB_URI no ambiente do serviço (ou use a variável mongoUri já usada pelo backend). ");
  }

  const mongoClient = new MongoClient(mongoUri);
  const discordClient = new Client({ intents: [GatewayIntentBits.Guilds] });

  try {
    await mongoClient.connect();
    const users = mongoClient.db(DATABASE_NAME).collection(USERS_COLLECTION);

    const rest = new REST({ version: "10" }).setToken(token);
    await registerGuildCommand(rest, applicationId, guildId);
    console.log(`Comando /${COMMAND_NAME} registrado no servidor configurado.`);

    discordClient.on("interactionCreate", async interaction => {
      if (!interaction.isChatInputCommand() || interaction.commandName !== COMMAND_NAME) return;

      if (!interaction.inGuild()) {
        await interaction.reply({ content: "Este comando só pode ser usado dentro do servidor.", ephemeral: true });
        return;
      }

      if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
        await interaction.reply({ content: "Só administradores do servidor podem usar este comando.", ephemeral: true });
        return;
      }

      await interaction.deferReply({ ephemeral: true });
      try {
        const playerId = interaction.options.getInteger("id", true);
        const newName = interaction.options.getString("name", true);
        const updated = await setPlayerName(users, playerId, newName);
        await interaction.editReply(
          `Nome atualizado para **${updated.name}** no jogador ID **${updated.id}**. Nome anterior: **${updated.previousName}**.`
        );
      } catch (error) {
        await interaction.editReply(`Não consegui alterar o nome: ${error.message}`);
      }
    });

    discordClient.once("error", error => {
      // Não registrar objetos de configuração nem valores de ambiente.
      console.error("Erro de conexão do bot Discord:", error.message);
    });

    await discordClient.login(token);
    console.log(`Bot Discord conectado como ${discordClient.user.tag}.`);

    const shutdown = async signal => {
      console.log(`Recebi ${signal}; encerrando o bot.`);
      discordClient.destroy();
      await mongoClient.close();
      process.exit(0);
    };
    process.once("SIGINT", () => void shutdown("SIGINT"));
    process.once("SIGTERM", () => void shutdown("SIGTERM"));
  } catch (error) {
    discordClient.destroy();
    await mongoClient.close().catch(() => {});
    throw error;
  }
}

module.exports = { buildCommand, setPlayerName, validateNewName, registerGuildCommand, startBot };

if (require.main === module) {
  startBot().catch(error => {
    console.error("Não foi possível iniciar o bot:", error.message);
    process.exitCode = 1;
  });
}

