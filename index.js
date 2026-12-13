const {
  Client, GatewayIntentBits, ActionRowBuilder, ButtonBuilder, ButtonStyle, REST, Routes,
  SlashCommandBuilder, InteractionContextType, ApplicationIntegrationType,
} = require('discord.js');

const db = require('./db');

const { DISCORD_TOKEN, CLIENT_ID } = process.env;
if (!DISCORD_TOKEN || !CLIENT_ID) {
  console.error('Missing DISCORD_TOKEN or CLIENT_ID');
  process.exit(1);
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
const games = new Map();

// Owner = the application's owner (or the owner of its team), looked up from Discord.
let ownerId = null;
async function loadOwner() {
  const app = await client.application.fetch();
  ownerId = app.owner?.ownerId ?? app.owner?.id ?? null; // Team has ownerId, User has id
}
const friendReqs = new Map(); // message id -> { from, to }
const OWNER_ONLY = 'Only the bot owner can use this command.'; // message id -> game
const LINES = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
const winner = b => { for (const [a,c,d] of LINES) if (b[a] && b[a]===b[c] && b[a]===b[d]) return b[a]; };

const TIMERS = [
  ['30 seconds', 30], ['1 minute', 60], ['5 minutes', 300], ['10 minutes', 600],
  ['15 minutes', 900], ['30 minutes', 1800], ['1 hour', 3600],
];
const label = s => (TIMERS.find(t => t[1] === s) || [`${s}s`])[0];

const board = (g, over) => [0,1,2].map(r => new ActionRowBuilder().addComponents(
  [0,1,2].map(c => { const i = r*3+c;
    return new ButtonBuilder().setCustomId(`ttt:${i}`).setLabel(g.board[i] || '\u200b')
      .setStyle(g.board[i]==='X' ? ButtonStyle.Primary : g.board[i]==='O' ? ButtonStyle.Danger : ButtonStyle.Secondary)
      .setDisabled(over || !!g.board[i]); })));

const invite = g => [new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId('accept').setLabel('Accept').setStyle(ButtonStyle.Success),
  new ButtonBuilder().setCustomId('decline').setLabel('Decline').setStyle(ButtonStyle.Danger))];

const turnText = g => `<@${g.players[0]}> (X) vs <@${g.players[1]}> (O)` +
  (g.deadline ? ` - ends <t:${Math.floor(g.deadline/1000)}:R> as a draw` : '') +
  `\n<@${g.players[g.turn]}>'s turn`;

const DRAW_TEXT = g => `Time's up - <@${g.players[0]}> vs <@${g.players[1]}> ended in a draw.`;

function expire(msgId, g) {
  if (!games.has(msgId)) return;
  games.delete(msgId);
  db.record(g.players[0], g.players[1], 'draw', 'timeout');
  g.interaction.editReply({ content: DRAW_TEXT(g), components: board(g, true), allowedMentions: { parse: [] } }).catch(() => {});
}

client.on('interactionCreate', async i => {
  try {
    if (db.enabled) await db.touch(i.user.id).catch(e => console.error('touch failed', e.message));

    if (i.isChatInputCommand() && ['ban', 'unban', 'eraseuserhistory'].includes(i.commandName)) {
      if (i.user.id !== ownerId) return i.reply({ content: OWNER_ONLY, ephemeral: true });
      if (!db.enabled) return i.reply({ content: 'The database is not set up yet.', ephemeral: true });
      const user = i.options.getUser('user', true);
      const who = `<@${user.id}>`;
      if (i.commandName === 'ban') {
        if (user.id === ownerId) return i.reply({ content: "You can't ban yourself.", ephemeral: true });
        await db.ban(user.id);
        return i.reply({ content: `${who} is banned from the bot.`, ephemeral: true, allowedMentions: { parse: [] } });
      }
      if (i.commandName === 'unban') {
        const was = await db.unban(user.id);
        return i.reply({ content: was ? `${who} is unbanned.` : `${who} was not banned.`, ephemeral: true, allowedMentions: { parse: [] } });
      }
      const n = await db.eraseHistory(user.id);
      return i.reply({ content: `Erased ${n} game${n === 1 ? '' : 's'} from ${who}'s history.`, ephemeral: true, allowedMentions: { parse: [] } });
    }

    if ((i.isChatInputCommand() || i.isButton()) && db.isBanned(i.user.id))
      return i.reply({ content: 'You are banned from this bot.', ephemeral: true });

    if (i.isChatInputCommand() && ['addfriend', 'friends', 'removefriend', 'block', 'unblock'].includes(i.commandName)) {
      if (!db.enabled) return i.reply({ content: 'The database is not set up yet.', ephemeral: true });
      const quiet = { parse: [] };
      const me = i.user.id;
      if (i.commandName === 'friends') {
        const list = await db.friendsOf(me);
        return i.reply({ content: list.length ? `Your friends (${list.length}):\n${list.map(f => `<@${f}>`).join('\n')}` : 'You have no friends added yet. Use /addfriend.', ephemeral: true, allowedMentions: quiet });
      }
      const user = i.options.getUser('user', true);
      if (user.bot || user.id === me) return i.reply({ content: 'Pick another human.', ephemeral: true });
      if (db.isBanned(user.id)) return i.reply({ content: 'That user is banned from the bot.', ephemeral: true });

      if (i.commandName === 'block') {
        const wasFriend = await db.block(me, user.id);
        for (const [id, r] of friendReqs) if ((r.from === me && r.to === user.id) || (r.from === user.id && r.to === me)) friendReqs.delete(id);
        return i.reply({ content: `You blocked <@${user.id}>. They can't challenge you or send you friend requests.${wasFriend ? ' They were removed from your friends.' : ''}`, ephemeral: true, allowedMentions: quiet });
      }
      if (i.commandName === 'unblock') {
        const was = await db.unblock(me, user.id);
        return i.reply({ content: was ? `You unblocked <@${user.id}>. They can challenge you again; friendship is not restored.` : `<@${user.id}> wasn't blocked.`, ephemeral: true, allowedMentions: quiet });
      }
      if (i.commandName === 'removefriend') {
        const was = await db.removeFriend(me, user.id);
        return i.reply({ content: was ? `<@${user.id}> is no longer your friend.` : `<@${user.id}> isn't your friend.`, ephemeral: true, allowedMentions: quiet });
      }
      // addfriend
      if (await db.blockedEither(me, user.id)) return i.reply({ content: "You can't send a friend request to that user.", ephemeral: true });
      if (await db.areFriends(me, user.id)) return i.reply({ content: `You're already friends with <@${user.id}>.`, ephemeral: true, allowedMentions: quiet });
      const msg = await i.reply({
        content: `<@${user.id}>, <@${me}> wants to be your friend on Tic-Tac-Toe.`,
        components: [new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('friend_accept').setLabel('Accept').setStyle(ButtonStyle.Success),
          new ButtonBuilder().setCustomId('friend_decline').setLabel('Decline').setStyle(ButtonStyle.Danger))],
        allowedMentions: { users: [user.id] }, fetchReply: true,
      });
      friendReqs.set(msg.id, { from: me, to: user.id });
      return;
    }

    if (i.isButton() && friendReqs.has(i.message.id)) {
      const r = friendReqs.get(i.message.id);
      if (i.user.id !== r.to)
        return i.reply({ content: `Only <@${r.to}> can answer this friend request.`, ephemeral: true, allowedMentions: { parse: [] } });
      friendReqs.delete(i.message.id);
      if (i.customId === 'friend_accept' && !(await db.blockedEither(r.from, r.to))) {
        await db.addFriend(r.from, r.to);
        return i.update({ content: `<@${r.from}> and <@${r.to}> are now friends.`, components: [], allowedMentions: { parse: [] } });
      }
      return i.update({ content: `<@${r.to}> declined the friend request from <@${r.from}>.`, components: [], allowedMentions: { parse: [] } });
    }

    if (i.isChatInputCommand() && i.commandName === 'challenge') {
      const opp = i.options.getUser('opponent', true);
      const seconds = i.options.getInteger('timer');
      if (db.isBanned(opp.id))
        return i.reply({ content: 'That user is banned from the bot.', ephemeral: true });
      if (db.enabled && await db.blockedEither(i.user.id, opp.id))
        return i.reply({ content: "You can't challenge that user.", ephemeral: true });
      if (opp.bot || opp.id === i.user.id)
        return i.reply({ content: 'Pick another human to challenge.', ephemeral: true });
      const g = { phase: 'pending', board: Array(9).fill(null), players: [i.user.id, opp.id], turn: 0, seconds, interaction: i };
      const msg = await i.reply({
        content: `<@${opp.id}>, <@${i.user.id}> challenges you to tic-tac-toe! Timer: ${seconds ? label(seconds) : 'none'}.`,
        components: invite(g), allowedMentions: { users: [opp.id] }, fetchReply: true,
      });
      games.set(msg.id, g);
      return;
    }

    if (i.isChatInputCommand() && (i.commandName === 'friendsleaderboard' || i.commandName === 'gameleaderboard')) {
      if (!db.enabled) return i.reply({ content: 'The database is not set up yet.', ephemeral: true });
      const friendsBoard = i.commandName === 'friendsleaderboard';
      const rows = await (friendsBoard ? db.topFriends(10) : db.topWins(10));
      const title = friendsBoard ? 'Most friends' : 'Most games won';
      const unit = friendsBoard ? 'friend' : 'win';
      if (!rows.length) return i.reply({ content: `**${title}**\nNobody on the board yet.` });
      const lines = rows.map((r, n) => `${n + 1}. <@${r.id}> - ${r.count} ${unit}${r.count === 1 ? '' : 's'}`);
      return i.reply({ content: `**${title} - top ${rows.length}**\n${lines.join('\n')}`, allowedMentions: { parse: [] } });
    }

    if (i.isChatInputCommand() && i.commandName === 'history') {
      if (!db.enabled) return i.reply({ content: 'Game history is not set up yet.', ephemeral: true });
      const user = i.options.getUser('user', true);
      const rows = await db.history(user.id, db.KEEP);
      const fs = await db.firstSeen(user.id);
      const ts = fs ? Math.floor(new Date(fs).getTime() / 1000) : null;
      const added = ts ? `Account created: <t:${ts}:d> <t:${ts}:t>` : 'Account created: not in the database yet';
      if (!rows.length) return i.reply({ content: `<@${user.id}> has no finished games yet.\n${added}`, allowedMentions: { parse: [] } });
      const icon = { Won: 'Won', Lost: 'Lost', Draw: 'Draw' };
      const lines = rows.map((r, n) => `${n + 1}. **${icon[r.outcome]}** vs <@${r.opponent}>${r.reason === 'timeout' ? ' (time ran out)' : ''} - <t:${Math.floor(new Date(r.at).getTime() / 1000)}:R>`);
      const won = rows.filter(r => r.outcome === 'Won').length, lost = rows.filter(r => r.outcome === 'Lost').length;
      return i.reply({ content: `Last ${rows.length} games for <@${user.id}> (${won}W ${lost}L ${rows.length - won - lost}D):\n${lines.join('\n')}\n${added}`, allowedMentions: { parse: [] } });
    }

    if (!i.isButton()) return;
    const g = games.get(i.message.id);
    if (!g) return i.reply({ content: 'This game has ended.', ephemeral: true });

    if (g.phase === 'pending') {
      if (i.user.id !== g.players[1])
        return i.reply({ content: `Only <@${g.players[1]}> can answer this challenge.`, ephemeral: true, allowedMentions: { parse: [] } });
      if (i.customId === 'decline') {
        games.delete(i.message.id);
        return i.update({ content: `<@${g.players[1]}> declined the challenge from <@${g.players[0]}>.`, components: [], allowedMentions: { parse: [] } });
      }
      if (db.enabled && await db.blockedEither(g.players[0], g.players[1])) {
        games.delete(i.message.id);
        return i.update({ content: 'This challenge is no longer available.', components: [], allowedMentions: { parse: [] } });
      }
      if (i.customId === 'accept') {
        g.phase = 'playing';
        if (g.seconds) {
          g.deadline = Date.now() + g.seconds * 1000;
          g.timeout = setTimeout(() => expire(i.message.id, g), g.seconds * 1000);
        }
        return i.update({ content: turnText(g), components: board(g), allowedMentions: { parse: [] } });
      }
      return;
    }

    if (!i.customId.startsWith('ttt:')) return;
    if (g.deadline && Date.now() >= g.deadline) {
      games.delete(i.message.id);
      clearTimeout(g.timeout);
      db.record(g.players[0], g.players[1], 'draw', 'timeout');
      return i.update({ content: DRAW_TEXT(g), components: board(g, true), allowedMentions: { parse: [] } });
    }
    if (i.user.id !== g.players[g.turn])
      return i.reply({ content: g.players.includes(i.user.id) ? 'Not your turn.' : 'This is not your game.', ephemeral: true });

    g.board[+i.customId.split(':')[1]] = g.turn ? 'O' : 'X';
    const w = winner(g.board), full = g.board.every(Boolean);
    const mover = i.user.id;
    g.turn ^= 1;
    if (w || full) {
      clearTimeout(g.timeout);
      games.delete(i.message.id);
      db.record(g.players[0], g.players[1], w ? (w === 'X' ? 'x' : 'o') : 'draw');
      return i.update({ content: w ? `<@${mover}> wins!` : "It's a draw.", components: board(g, true), allowedMentions: { parse: [] } });
    }
    g.interaction = i; // fresh token for the timeout edit
    return i.update({ content: turnText(g), components: board(g), allowedMentions: { parse: [] } });
  } catch (e) { console.error(e); }
});

(async () => {
  const cmd = new SlashCommandBuilder().setName('challenge').setDescription('Challenge someone to tic-tac-toe')
    .setIntegrationTypes([ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall])
    .setContexts([InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel])
    .addUserOption(o => o.setName('opponent').setDescription('Who to challenge').setRequired(true))
    .addIntegerOption(o => o.setName('timer').setDescription('Play time before the game is a draw (default: no timer)')
      .addChoices(...TIMERS.map(([name, value]) => ({ name, value }))));
  const hist = new SlashCommandBuilder().setName('history').setDescription("Show a player's last 3 games")
    .setIntegrationTypes([ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall])
    .setContexts([InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel])
    .addUserOption(o => o.setName('user').setDescription('Whose history to show').setRequired(true));
  const socialCmd = (name, desc, withUser = true) => {
    const c = new SlashCommandBuilder().setName(name).setDescription(desc)
      .setIntegrationTypes([ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall])
      .setContexts([InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel]);
    if (withUser) c.addUserOption(o => o.setName('user').setDescription('Which user').setRequired(true));
    return c;
  };
  const social = [
    socialCmd('addfriend', 'Send a friend request'),
    socialCmd('friends', 'Show your friends list', false),
    socialCmd('removefriend', 'Remove a friend'),
    socialCmd('block', "Block a user: they can't challenge you"),
    socialCmd('unblock', 'Unblock a user you blocked'),
    socialCmd('friendsleaderboard', 'Top 10 people with the most friends', false),
    socialCmd('gameleaderboard', 'Top 10 people with the most games won', false),
  ];
  const ownerCmd = (name, desc) => new SlashCommandBuilder().setName(name).setDescription(desc)
    .setDefaultMemberPermissions(0)
    .setIntegrationTypes([ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall])
    .setContexts([InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel])
    .addUserOption(o => o.setName('user').setDescription('Which user').setRequired(true));
  const ban = ownerCmd('ban', 'Owner only: ban a user from the bot');
  const unban = ownerCmd('unban', 'Owner only: unban a user from the bot');
  const erase = ownerCmd('eraseuserhistory', "Owner only: erase a user's game history");
  await db.init();
  await new REST().setToken(DISCORD_TOKEN).put(Routes.applicationCommands(CLIENT_ID), { body: [cmd.toJSON(), hist.toJSON(), ban.toJSON(), unban.toJSON(), erase.toJSON(), ...social.map(c => c.toJSON())] });
  await client.login(DISCORD_TOKEN);
  await loadOwner();
  console.log('Bot ready, owner', ownerId);
})().catch(e => { console.error(e); process.exit(1); });
