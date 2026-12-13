const { Client, GatewayIntentBits, ActionRowBuilder, ButtonBuilder, ButtonStyle, REST, Routes, SlashCommandBuilder } = require('discord.js');

const { DISCORD_TOKEN, CLIENT_ID } = process.env;
if (!DISCORD_TOKEN || !CLIENT_ID) {
  console.error('Missing DISCORD_TOKEN or CLIENT_ID');
  process.exit(1);
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
const games = new Map();
const LINES = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
const winner = b => { for (const [a,c,d] of LINES) if (b[a] && b[a]===b[c] && b[a]===b[d]) return b[a]; };

const render = (g, over) => [0,1,2].map(r => new ActionRowBuilder().addComponents(
  [0,1,2].map(c => { const i = r*3+c;
    return new ButtonBuilder().setCustomId(`ttt:${i}`).setLabel(g.board[i] || '\u200b')
      .setStyle(g.board[i]==='X' ? ButtonStyle.Primary : g.board[i]==='O' ? ButtonStyle.Danger : ButtonStyle.Secondary)
      .setDisabled(over || !!g.board[i]); })));

client.on('interactionCreate', async i => {
  if (i.isChatInputCommand() && i.commandName === 'tictactoe') {
    const opp = i.options.getUser('opponent');
    if (opp.bot || opp.id === i.user.id) return i.reply({ content: 'Pick another human opponent.', ephemeral: true });
    const g = { board: Array(9).fill(null), players: [i.user.id, opp.id], turn: 0 };
    const msg = await i.reply({ content: `<@${g.players[0]}> (X) vs <@${g.players[1]}> (O) - X goes first`, components: render(g), fetchReply: true });
    games.set(msg.id, g);
  } else if (i.isButton() && i.customId.startsWith('ttt:')) {
    const g = games.get(i.message.id);
    if (!g) return i.reply({ content: 'This game has ended.', ephemeral: true });
    if (i.user.id !== g.players[g.turn]) return i.reply({ content: 'Not your turn.', ephemeral: true });
    g.board[+i.customId.split(':')[1]] = g.turn ? 'O' : 'X';
    const w = winner(g.board), full = g.board.every(Boolean);
    const mover = i.user.id;
    g.turn ^= 1;
    const text = w ? `<@${mover}> wins!` : full ? "It's a draw." : `<@${g.players[g.turn]}>'s turn`;
    await i.update({ content: text, components: render(g, !!w || full) });
    if (w || full) games.delete(i.message.id);
  }
});

(async () => {
  const cmd = new SlashCommandBuilder().setName('tictactoe').setDescription('Play tic-tac-toe')
    .addUserOption(o => o.setName('opponent').setDescription('Who to play').setRequired(true));
  await new REST().setToken(DISCORD_TOKEN).put(Routes.applicationCommands(CLIENT_ID), { body: [cmd.toJSON()] });
  await client.login(DISCORD_TOKEN);
  console.log('Bot ready');
})().catch(e => { console.error(e); process.exit(1); });
