const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { createClient } = require('@supabase/supabase-js');
const QRCode = require('qrcode');
const crypto = require('crypto');
const path = require('path');
require('dotenv').config();

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const BTC_ADDRESS = process.env.BTC_ADDRESS || 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh';

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error('❌ تأكد من ضبط SUPABASE_URL و SUPABASE_SERVICE_ROLE_KEY');
  process.exit(1);
}
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function hashPassword(pwd) {
  return crypto.createHash('sha256').update(pwd).digest('hex');
}

app.post('/api/register', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'بيانات ناقصة' });
  const { data: existing } = await supabase.from('users').select('id').eq('username', username).maybeSingle();
  if (existing) return res.status(400).json({ error: 'اسم المستخدم موجود' });
  const { data, error } = await supabase.from('users').insert({ username, password: hashPassword(password), points_balance: 100 }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true, userId: data.id, username: data.username, balance: data.points_balance });
});

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;
  const { data: user } = await supabase.from('users').select('*').eq('username', username).maybeSingle();
  if (!user || user.password !== hashPassword(password)) return res.status(401).json({ error: 'بيانات خاطئة' });
  res.json({ success: true, userId: user.id, username: user.username, balance: user.points_balance });
});

app.get('/api/balance/:userId', async (req, res) => {
  const { data: user } = await supabase.from('users').select('points_balance').eq('id', req.params.userId).maybeSingle();
  if (!user) return res.status(404).json({ error: 'مستخدم غير موجود' });
  res.json({ balance: user.points_balance });
});

app.post('/api/create-payment', async (req, res) => {
  const { userId, dollars } = req.body;
  const points = dollars * 100;
  const requestId = crypto.randomBytes(8).toString('hex');
  const btcAmount = (dollars / 60000).toFixed(8);
  const bip21Uri = `bitcoin:${BTC_ADDRESS}?amount=${btcAmount}&label=MCN-${requestId}`;
  await supabase.from('payment_requests').insert({ user_id: userId, amount_points: points, bitcoin_address: BTC_ADDRESS });
  const qrCode = await QRCode.toDataURL(bip21Uri);
  res.json({ success: true, points, btcAmount, btcAddress: BTC_ADDRESS, bip21Uri, qrCode, requestId });
});

app.post('/api/confirm-payment/:requestId', async (req, res) => {
  const { data: reqs } = await supabase.from('payment_requests').select('*').eq('status', 'pending').order('created_at', { ascending: false }).limit(1);
  if (!reqs || reqs.length === 0) return res.status(404).json({ error: 'لا يوجد طلب معلق' });
  const pending = reqs[0];
  await supabase.from('payment_requests').update({ status: 'completed' }).eq('id', pending.id);
  const { data: u1 } = await supabase.from('users').select('points_balance').eq('id', pending.user_id).single();
  await supabase.from('users').update({ points_balance: u1.points_balance + pending.amount_points }).eq('id', pending.user_id);
  await supabase.from('transactions').insert({ sender_id: 0, receiver_id: pending.user_id, amount: pending.amount_points, type: 'purchase', description: `شراء ${pending.amount_points} نقطة` });
  const { data: u2 } = await supabase.from('users').select('points_balance').eq('id', pending.user_id).single();
  res.json({ success: true, newBalance: u2.points_balance });
});

app.post('/api/send-gift', async (req, res) => {
  const { senderId, receiverUsername, amount } = req.body;
  const { data: sender } = await supabase.from('users').select('*').eq('id', senderId).single();
  const { data: receiver } = await supabase.from('users').select('*').eq('username', receiverUsername).single();
  if (!receiver) return res.status(404).json({ error: 'المستلم غير موجود' });
  if (sender.points_balance < amount) return res.status(400).json({ error: 'رصيد غير كافٍ' });
  if (amount <= 0) return res.status(400).json({ error: 'مبلغ غير صالح' });
  await supabase.from('users').update({ points_balance: sender.points_balance - amount }).eq('id', senderId);
  await supabase.from('users').update({ points_balance: receiver.points_balance + amount }).eq('id', receiver.id);
  await supabase.from('transactions').insert({ sender_id: senderId, receiver_id: receiver.id, amount, type: 'gift', description: 'هدية' });
  res.json({ success: true, newBalance: sender.points_balance - amount });
});

app.post('/api/purchase-feature', async (req, res) => {
  const { userId, featureName, cost, durationDays } = req.body;
  const { data: user } = await supabase.from('users').select('points_balance').eq('id', userId).single();
  if (user.points_balance < cost) return res.status(400).json({ error: 'رصيد غير كافٍ' });
  await supabase.from('users').update({ points_balance: user.points_balance - cost }).eq('id', userId);
  const expiresAt = new Date(Date.now() + durationDays * 86400000).toISOString();
  await supabase.from('features').insert({ user_id: userId, feature_name: featureName, expires_at: expiresAt });
  await supabase.from('transactions').insert({ sender_id: userId, receiver_id: 0, amount: cost, type: 'subscription', description: `اشتراك: ${featureName}` });
  const { data: u } = await supabase.from('users').select('points_balance').eq('id', userId).single();
  res.json({ success: true, newBalance: u.points_balance, expiresAt });
});

app.get('/api/features/:userId', async (req, res) => {
  const { data } = await supabase.from('features').select('feature_name').eq('user_id', req.params.userId).gt('expires_at', new Date().toISOString());
  res.json({ features: (data || []).map(f => f.feature_name) });
});

app.get('/api/servers', async (req, res) => {
  const { data: servers } = await supabase.from('servers').select('*');
  const { data: channels } = await supabase.from('channels').select('*');
  res.json({ servers, channels });
});

app.get('/api/messages/:channelId', async (req, res) => {
  const { data } = await supabase.from('messages').select('*').eq('channel_id', req.params.channelId).order('created_at', { ascending: false }).limit(50);
  res.json({ messages: (data || []).reverse() });
});

app.get('/api/posts', async (req, res) => {
  const { data } = await supabase.from('posts').select('*').order('created_at', { ascending: false });
  res.json({ posts: data || [] });
});

app.post('/api/posts', async (req, res) => {
  const { userId, username, title, content } = req.body;
  if (!title) return res.status(400).json({ error: 'العنوان مطلوب' });
  const { data, error } = await supabase.from('posts').insert({ user_id: userId, username, title, content }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true, post: data });
});

app.post('/api/vote', async (req, res) => {
  const { postId, userId, voteType } = req.body;
  const { data: existing } = await supabase.from('votes').select('*').eq('post_id', postId).eq('user_id', userId).maybeSingle();
  if (existing) {
    if (existing.vote_type === voteType) {
      await supabase.from('votes').delete().eq('id', existing.id);
      const field = voteType === 'up' ? 'upvotes' : 'downvotes';
      const { data: post } = await supabase.from('posts').select(field).eq('id', postId).single();
      await supabase.from('posts').update({ [field]: post[field] - 1 }).eq('id', postId);
      return res.json({ success: true, action: 'removed' });
    }
    await supabase.from('votes').update({ vote_type: voteType }).eq('id', existing.id);
    const oldField = existing.vote_type === 'up' ? 'upvotes' : 'downvotes';
    const newField = voteType === 'up' ? 'upvotes' : 'downvotes';
    const { data: post } = await supabase.from('posts').select('upvotes, downvotes').eq('id', postId).single();
    await supabase.from('posts').update({ [oldField]: post[oldField] - 1, [newField]: post[newField] + 1 }).eq('id', postId);
    return res.json({ success: true, action: 'changed' });
  }
  await supabase.from('votes').insert({ post_id: postId, user_id: userId, vote_type: voteType });
  const field = voteType === 'up' ? 'upvotes' : 'downvotes';
  const { data: post } = await supabase.from('posts').select(field).eq('id', postId).single();
  await supabase.from('posts').update({ [field]: post[field] + 1 }).eq('id', postId);
  res.json({ success: true, action: 'added' });
});

app.get('/api/comments/:postId', async (req, res) => {
  const { data } = await supabase.from('comments').select('*').eq('post_id', req.params.postId).order('created_at', { ascending: true });
  res.json({ comments: data || [] });
});

app.post('/api/comments', async (req, res) => {
  const { postId, userId, username, content } = req.body;
  if (!content) return res.status(400).json({ error: 'التعليق مطلوب' });
  const { data, error } = await supabase.from('comments').insert({ post_id: postId, user_id: userId, username, content }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true, comment: data });
});

io.on('connection', (socket) => {
  console.log('🔌 متصل:', socket.id);
  socket.on('join_channel', (channelId) => socket.join(`channel_${channelId}`));
  socket.on('send_message', async (data) => {
    const { channelId, userId, username, content } = data;
    const { data: msg, error } = await supabase.from('messages').insert({ channel_id: channelId, user_id: userId, username, content }).select().single();
    if (error) return console.error('خطأ:', error);
    io.to(`channel_${channelId}`).emit('receive_message', msg);
  });
  socket.on('disconnect', () => console.log('❌ قطع الاتصال'));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🚀 MCN يعمل على المنفذ ${PORT}`));
