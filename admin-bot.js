require("dotenv").config();
const express = require('express');
const TelegramBot = require("node-telegram-bot-api");
const admin = require("firebase-admin");
const axios = require("axios");
const { GoogleGenerativeAI } = require("@google/generative-ai");

// ==========================================
// 0. DUMMY WEB SERVER (For Render.com / UptimeRobot)
// ==========================================
const app = express();
const PORT = process.env.PORT || 3000;

app.get('/', (req, res) => {
  res.send('SCC Master Bot is alive and running 24/7!');
});

app.listen(PORT, () => {
  console.log(`🌐 Dummy web server running on port ${PORT}`);
});

// ==========================================
// 1. CONFIGURATION & ROLES
// ==========================================
const CONFIG = {
  botToken: process.env.BOT_TOKEN,
  adminId: process.env.ADMIN_ID,
  supportAgents: (process.env.SUPPORT_AGENTS || "").split(",").filter(Boolean),
  firebaseDbUrl: process.env.FIREBASE_DB_URL,
  geminiApiKey: process.env.GEMINI_API_KEY
};

// Wallets load directly from .env
const WALLETS = {
  "BTC": process.env.TRUST_WALLET_BTC,
  "USDT-BEP20": process.env.TRUST_WALLET_EVM,
  "USDT-TRC20": process.env.TRUST_WALLET_TRON
};

const API_KEYS = {
  tron: process.env.TRONGRID_API_KEY,
  btc: process.env.BLOCKCYPHER_TOKEN,
  bsc: process.env.BSCSCAN_API_KEY 
};

const IMAGES = {
  welcome: "https://images.unsplash.com/photo-1621504450181-5d356f61d307?q=80&w=1000&auto=format&fit=crop", 
  payment: "https://images.unsplash.com/photo-1642104704074-907c0698cbd9?q=80&w=1000&auto=format&fit=crop"
};

function isAdmin(id) { return id.toString() === CONFIG.adminId; }
function isStaff(id) { return isAdmin(id) || CONFIG.supportAgents.includes(id.toString()); }
function getAllStaff() { return [CONFIG.adminId, ...CONFIG.supportAgents]; }

// ==========================================
// 2. FIREBASE INITIALIZATION
// ==========================================
let serviceAccount;
try {
  // If hosted on Render, read from Environment Variables
  if (process.env.FIREBASE_CREDENTIALS) {
    serviceAccount = JSON.parse(process.env.FIREBASE_CREDENTIALS);
  } else {
    // If running locally, read from the file
    serviceAccount = require("./serviceAccountKey.json");
  }
} catch (err) {
  console.error("❌ Firebase Credentials Error: Cannot parse JSON. Check your FIREBASE_CREDENTIALS variable.");
}

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    databaseURL: CONFIG.firebaseDbUrl
  });
}
const db = admin.database();

const bot = new TelegramBot(CONFIG.botToken, { polling: true });
bot.on("polling_error", () => {}); 

const userStates = {};
const activeSupportChats = new Set();

let globalSettings = { discount: 0, freeTrialEnabled: false };
db.ref("settings").on("value", (snap) => {
  const val = snap.val() || {};
  globalSettings.discount = val.discount || 0;
  globalSettings.freeTrialEnabled = val.freeTrialEnabled || false;
});

const BASE_PRICES = { "1": 5.20, "7": 10.20, "15": 15.20, "30": 25.20, "9999": 120.00 };

console.log("🚀 SCC Master Bot ONLINE! All features fully active.");

// ==========================================
// 3. HELPER FUNCTIONS
// ==========================================
function escapeMarkdown(text) {
  if (!text) return "";
  return String(text).replace(/([_*\\~`>#+\-=|{}.!])/g, "\\$1");
}

function getDiscountedPrice(days) {
  const base = BASE_PRICES[days];
  if (globalSettings.discount === 0) return base.toFixed(2);
  return (base * (1 - (globalSettings.discount / 100))).toFixed(2);
}

function getSupportButton() {
  return [{ text: "🎧 Contact Live Support", callback_data: "cmd|support_req" }];
}

async function generateUniqueAmount(baseUsd) {
  let uniqueAmount = 0;
  let isUnique = false;
  while (!isUnique) {
    const randomCents = (Math.floor(Math.random() * 99) + 1) / 1000;
    uniqueAmount = parseFloat((baseUsd + randomCents).toFixed(3));
    const snap = await db.ref("pendingOrders").orderByChild("expectedAmount").equalTo(uniqueAmount).once("value");
    if (!snap.exists()) isUnique = true;
  }
  return uniqueAmount;
}

function sendDetailedReceipt(chatId, orderId, data, method) {
  const planText = data.days >= 9999 ? "Lifetime" : `${data.days} Days`;
  const receipt = `🎉 *PAYMENT CONFIRMED!* \n\n` +
                  `🛡️ *Verification:* ${method}\n` +
                  `🔖 *Order ID:* \`${orderId}\`\n` +
                  `💵 *Amount Paid:* \`${data.expectedAmount} ${data.network}\`\n` +
                  `🏦 *Sent To:* \`${WALLETS[data.network]}\`\n` +
                  `📦 *Plan Added:* ${planText}\n\n` +
                  `🟢 Your Stake script is now *ACTIVE*! Thank you for your business.`;
                  
  bot.sendMessage(chatId, receipt, { parse_mode: "Markdown", reply_markup: JSON.stringify({ inline_keyboard: [getSupportButton()] }) }).catch(()=>{});
}

// ==========================================
// 4. HUMAN-LIKE AI ENGINE (Gemini)
// ==========================================
const genAI = new GoogleGenerativeAI(CONFIG.geminiApiKey);

async function getAIResponse(userText, lang, chatId) {
  try {
    let orderContext = "No pending orders.";
    const snap = await db.ref("pendingOrders").orderByChild("chatId").equalTo(chatId).once("value");
    if (snap.exists()) {
      const orders = [];
      snap.forEach(child => { if(child.val().status === 'pending') orders.push(child.val()); });
      if (orders.length > 0) {
        orderContext = `User has a pending order for ${orders[0].expectedAmount} ${orders[0].network}. They need to send it to the exact address shown in their invoice.`;
      }
    }

    const langMap = { "en": "English", "hi": "Hindi", "hinglish": "Hinglish (mix of Hindi and English)" };
    const prompt = `System Data: ${orderContext}.
    You are a real human customer support agent for 'Stake Code Claimer Pro'. 
    Speak fluently in ${langMap[lang] || "English"}. Be extremely warm, empathetic, and conversational like a real person.
    If they ask about an order, refer to the System Data. If they need to buy, tell them to use the /menu. Do NOT use markdown.
    User says: "${userText}"`;
    
    const model = genAI.getGenerativeModel({ model: "gemini-1.5-flash" });
    const result = await model.generateContent(prompt);
    return result.response.text();
  } catch (e) {
    return "I'm so sorry, I'm handling a lot of requests right now! Please use the /menu below. 👇";
  }
}

// ==========================================
// 5. AUTOMATED BLOCKCHAIN SCANNER
// ==========================================
async function scanBlockchains() {
  try {
    const snap = await db.ref("pendingOrders").once("value");
    const orders = snap.val() || {};

    for (const [orderId, data] of Object.entries(orders)) {
      if (data.status !== "pending") continue;
      let paymentFound = false;

      // TRX SCANNER
      if (data.network === "USDT-TRC20" && API_KEYS.tron) {
        const url = `https://api.trongrid.io/v1/accounts/${WALLETS["USDT-TRC20"]}/transactions/trc20`;
        const res = await axios.get(url, { headers: { "TRON-PRO-API-KEY": API_KEYS.tron } }).catch(()=>({data:{}}));
        for (const tx of (res.data.data || [])) {
          const amt = parseFloat(tx.value) / 1000000;
          if (tx.token_info && tx.token_info.symbol === "USDT" && amt === data.expectedAmount && tx.block_timestamp > data.timestamp) {
            paymentFound = true; break;
          }
        }
      }

      // BSC SCANNER (Etherscan V2)
      if (data.network === "USDT-BEP20" && API_KEYS.bsc) {
        const contract = "0x55d398326f99059fF775485246999027B3197955";
        const url = `https://api.etherscan.io/v2/api?chainid=56&module=account&action=tokentx&contractaddress=${contract}&address=${WALLETS["USDT-BEP20"]}&page=1&offset=10&sort=desc&apikey=${API_KEYS.bsc}`;
        const res = await axios.get(url).catch(()=>({data:{}}));
        for (const tx of (res.data.result || [])) {
          const amt = parseFloat(tx.value) / 1e18;
          if (amt === data.expectedAmount && (tx.timeStamp * 1000) > data.timestamp) {
            paymentFound = true; break;
          }
        }
      }

      // BTC SCANNER
      if (data.network === "BTC" && API_KEYS.btc) {
        const url = `https://api.blockcypher.com/v1/btc/main/addrs/${WALLETS["BTC"]}/full?token=${API_KEYS.btc}`;
        const res = await axios.get(url).catch(()=>({data:{}}));
        for (const tx of (res.data.txs || [])) {
          const rxDate = new Date(tx.received).getTime();
          for (const out of (tx.outputs || [])) {
            if (out.addresses && out.addresses.includes(WALLETS["BTC"])) {
              if ((out.value / 100000000) === data.expectedAmount && rxDate > data.timestamp) {
                paymentFound = true; break;
              }
            }
          }
          if (paymentFound) break;
        }
      }

      if (paymentFound) {
        await db.ref(`pendingOrders/${orderId}`).update({ status: "paid" });
        const userSnap = await db.ref(`users/${data.username}`).once("value");
        const currentExp = (userSnap.exists() && userSnap.val().expiresAt > Date.now()) ? userSnap.val().expiresAt : Date.now();
        const addedTime = data.days >= 9999 ? (100 * 365 * 24 * 60 * 60 * 1000) : (data.days * 24 * 60 * 60 * 1000);
        
        await db.ref(`users/${data.username}`).update({ expiresAt: currentExp + addedTime, isActive: true, chatId: data.chatId });
        
        sendDetailedReceipt(data.chatId, orderId, data, "Automated Blockchain Scanner");
        getAllStaff().forEach(id => bot.sendMessage(id, `💰 *AUTO-PAYMENT SUCCESS*\nOrder: \`${orderId}\`\nUser: \`${data.username}\``, { parse_mode: "Markdown" }).catch(()=>{}));
      }
    }
  } catch (error) {}
}
setInterval(scanBlockchains, 60000);

// ==========================================
// 6. COMMANDS & NAVIGATION
// ==========================================
bot.onText(/\/(admin)/, (msg) => {
  const chatId = msg.chat.id.toString();
  if (!isStaff(chatId)) return;
  
  const buttons = [
    [{ text: "📋 View Users", callback_data: "cmd|admin_users" }, { text: "⏳ Pending Orders", callback_data: "cmd|admin_pending" }]
  ];
  
  if (isAdmin(chatId)) {
    buttons.push([{ text: "📢 Broadcast", callback_data: "cmd|admin_broadcast" }, { text: "⚙️ Settings", callback_data: "cmd|admin_settings" }]);
  }

  bot.sendMessage(chatId, isAdmin(chatId) ? "👑 *MASTER ADMIN DASHBOARD*" : "👨‍💻 *SUPPORT AGENT DASHBOARD*", { parse_mode: "Markdown", reply_markup: JSON.stringify({ inline_keyboard: buttons }) }).catch(()=>{});
});

bot.onText(/\/(list)/, async (msg) => {
  if (!isStaff(msg.chat.id)) return;
  const snap = await db.ref("users").once("value");
  let text = "📋 *Active Users List:*\n\n";
  for (const [uname, data] of Object.entries(snap.val() || {})) {
    if (data.expiresAt > Date.now()) {
      text += `🟢 \`${uname}\` (${Math.floor((data.expiresAt - Date.now()) / 86400000)}d left)\n`;
    }
  }
  bot.sendMessage(msg.chat.id, text === "📋 *Active Users List:*\n\n" ? "📭 No active users." : text, { parse_mode: "Markdown" }).catch(()=>{});
});

bot.onText(/\/(wallets)/, (msg) => {
  if (!isAdmin(msg.chat.id)) return;
  const text = `🏦 *Your Configured Wallets (From .env):*\n\n*BTC:* \`${WALLETS["BTC"]}\`\n*USDT (BSC):* \`${WALLETS["USDT-BEP20"]}\`\n*USDT (TRX):* \`${WALLETS["USDT-TRC20"]}\``;
  bot.sendMessage(msg.chat.id, text, { parse_mode: "Markdown" }).catch(()=>{});
});

bot.onText(/\/(start|menu)/, async (msg) => {
  const chatId = msg.chat.id;
  if (isStaff(chatId)) return bot.sendMessage(chatId, "Type /admin for your dashboard.").catch(()=>{});
  
  await db.ref(`all_chat_ids/${chatId}`).set(true);

  if (!userStates[chatId] || !userStates[chatId].lang) {
    const opts = { reply_markup: JSON.stringify({ inline_keyboard: [[{ text: "🇺🇸 English", callback_data: "lang|en" }, { text: "🇮🇳 Hindi", callback_data: "lang|hi" }, { text: "😎 Hinglish", callback_data: "lang|hinglish" }]] })};
    return bot.sendMessage(chatId, "🌍 *Please select your language:*", { parse_mode: "Markdown", ...opts }).catch(()=>{});
  }
  return sendMainMenu(chatId, userStates[chatId].lang);
});

function sendMainMenu(chatId, lang) {
  const buttons = [[{ text: "🛒 Buy Premium Plan", callback_data: "cmd|menu_buy" }]];
  if (globalSettings.freeTrialEnabled) buttons.push([{ text: "🎁 Claim Free Trial", callback_data: "cmd|menu_free_trial" }]);
  buttons.push([{ text: "👤 My Profile", callback_data: "cmd|menu_profile" }, { text: "📜 Recent Orders", callback_data: "cmd|my_orders" }]);
  buttons.push(getSupportButton());

  const opts = { reply_markup: JSON.stringify({ inline_keyboard: buttons }) };
  let caption = `🔥 *WELCOME TO STAKE CODE CLAIMER PRO* 🔥\n\nAutomatically claim Stake.com drops directly to your account. Select an option below:`;
  bot.sendPhoto(chatId, IMAGES.welcome, { caption, parse_mode: "Markdown", ...opts }).catch(()=>{});
}

// ==========================================
// 7. CALLBACK ROUTER
// ==========================================
bot.on("callback_query", async (cb) => {
  const action = cb.data;
  const chatId = cb.message.chat.id;
  const msgId = cb.message.message_id;

  if (!userStates[chatId]) userStates[chatId] = { step: "none", lang: "en" };
  bot.answerCallbackQuery(cb.id).catch(()=>{});

  let cmd = action, arg1 = null, arg2 = null;
  if (action.includes("|")) {
    const parts = action.split("|");
    cmd = parts[0]; arg1 = parts[1]; arg2 = parts[2];
  }

  // --- STAFF/ADMIN ACTIONS ---
  if (isStaff(chatId)) {
    
    if (isAdmin(chatId) && cmd === "cmd" && arg1 === "admin_settings") {
      const opts = { reply_markup: JSON.stringify({ inline_keyboard: [
        [{ text: "✍️ Custom Discount %", callback_data: "cmd|set_custom_discount" }],
        [{ text: "Discount OFF", callback_data: "set_discount|0" }, { text: "20% OFF", callback_data: "set_discount|20" }],
        [{ text: "50% OFF", callback_data: "set_discount|50" }, { text: "100% FREE", callback_data: "set_discount|100" }],
        [{ text: globalSettings.freeTrialEnabled ? "🔴 Disable Free Trial" : "🟢 Enable Free Trial", callback_data: "cmd|toggle_freetrial" }],
        [{ text: "🔙 Back", callback_data: "cmd|admin_dash" }]
      ]})};
      return bot.editMessageText(`⚙️ *Settings*\nDiscount: *${globalSettings.discount}%*\nFree Trial: *${globalSettings.freeTrialEnabled ? "ON" : "OFF"}*`, { chat_id: chatId, message_id: msgId, parse_mode: "Markdown", ...opts }).catch(()=>{});
    }

    if (isAdmin(chatId) && cmd === "cmd" && arg1 === "set_custom_discount") {
      userStates[chatId] = { step: "awaiting_custom_discount" };
      return bot.sendMessage(chatId, "✍️ Type the numerical percentage (e.g. `15`):", { parse_mode: "Markdown" }).catch(()=>{});
    }

    if (isAdmin(chatId) && cmd === "set_discount") {
      await db.ref("settings/discount").set(parseInt(arg1));
      return bot.sendMessage(chatId, `✅ Discount set to ${arg1}%`).catch(()=>{});
    }

    if (isAdmin(chatId) && cmd === "cmd" && arg1 === "toggle_freetrial") {
      await db.ref("settings/freeTrialEnabled").set(!globalSettings.freeTrialEnabled);
      return bot.sendMessage(chatId, `✅ Free Trial toggled.`).catch(()=>{});
    }

    if (isAdmin(chatId) && cmd === "cmd" && arg1 === "admin_broadcast") {
      const opts = { reply_markup: JSON.stringify({ inline_keyboard: [
        [{ text: "💬 Write Custom Message", callback_data: "cmd|write_broadcast" }],
        [{ text: "🎁 Send 'Saturday + 7 Days' Template", callback_data: "cmd|send_template_saturday" }],
        [{ text: "🔙 Back", callback_data: "cmd|admin_dash" }]
      ]})};
      return bot.editMessageText("📢 *Broadcast Center*\nSelect an option below:", { chat_id: chatId, message_id: msgId, parse_mode: "Markdown", ...opts }).catch(()=>{});
    }

    if (isAdmin(chatId) && cmd === "cmd" && arg1 === "write_broadcast") {
      userStates[chatId].step = "broadcasting";
      return bot.sendMessage(chatId, "📢 *Broadcast Mode*\nSend a message or photo. (Send /cancel to abort)", { parse_mode: "Markdown" }).catch(()=>{});
    }

    if (isAdmin(chatId) && cmd === "cmd" && arg1 === "send_template_saturday") {
      const msgText = `📢 *IMPORTANT ANNOUNCEMENT*\n\nThe bot will be active starting this Saturday. All details will be sent to you shortly.\n\n🎁 *For the inconvenience, we are giving everyone a custom 7-Day extension from our side! Enjoy!*`;
      bot.sendMessage(chatId, "⏳ Sending template...").catch(()=>{});
      const snap = await db.ref("all_chat_ids").once("value");
      for (const uid of Object.keys(snap.val() || {})) {
        if (!isStaff(uid)) bot.sendMessage(uid, msgText, { parse_mode: "Markdown", reply_markup: JSON.stringify({ inline_keyboard: [getSupportButton()] }) }).catch(()=>{});
      }
      return bot.sendMessage(chatId, `✅ Template Broadcast sent successfully!`).catch(()=>{});
    }

    if (cmd === "cmd" && arg1 === "admin_users") {
      const snap = await db.ref("users").once("value");
      const inline_keyboard = [];
      for (const [uname, data] of Object.entries(snap.val() || {})) {
        const days = Math.floor((data.expiresAt - Date.now()) / 86400000);
        const icon = days > 0 ? "🟢" : "🔴";
        inline_keyboard.push([{ text: `${icon} ${uname} (${days}d)`, callback_data: `manage|${uname}` }]);
      }
      inline_keyboard.push([{ text: "🔙 Back", callback_data: "cmd|admin_dash" }]);
      if (inline_keyboard.length === 1) return bot.sendMessage(chatId, "📭 No users found.").catch(()=>{});
      return bot.editMessageText("📋 *Select a user:*", { chat_id: chatId, message_id: msgId, parse_mode: "Markdown", reply_markup: JSON.stringify({ inline_keyboard }) }).catch(()=>{});
    }

    if (cmd === "manage") {
      const uname = arg1;
      const snap = await db.ref(`users/${uname}`).once("value");
      const targetChatId = snap.exists() ? snap.val().chatId : null;
      
      const buttons = [
        [{ text: "💬 Message User", callback_data: `admininitchat|${targetChatId}` }],
        [{ text: "⏳ Add +7 Days", callback_data: `extend|${uname}|7` }, { text: "⏳ Add +30 Days", callback_data: `extend|${uname}|30` }],
        [{ text: "✍️ Add Custom Days", callback_data: `customdays|${uname}` }],
        [{ text: "👑 Lifetime", callback_data: `extend|${uname}|9999` }, { text: "❌ Deactivate", callback_data: `remove|${uname}` }],
        [{ text: "🔙 Back", callback_data: "cmd|admin_users" }]
      ];
      return bot.editMessageText(`🛠 *Managing:* \`${escapeMarkdown(uname)}\``, { chat_id: chatId, message_id: msgId, parse_mode: "Markdown", reply_markup: JSON.stringify({inline_keyboard: buttons}) }).catch(()=>{});
    }

    if (cmd === "customdays") {
      userStates[chatId] = { step: "awaiting_custom_days", targetUname: arg1 };
      return bot.sendMessage(chatId, `✍️ How many days to add to ${arg1}? Type a number:`).catch(()=>{});
    }

    if (cmd === "extend") {
      const uname = arg1, days = parseInt(arg2);
      const snap = await db.ref(`users/${uname}`).once("value");
      if (snap.exists()) {
        const curExp = snap.val().expiresAt > Date.now() ? snap.val().expiresAt : Date.now();
        const addMs = days >= 9999 ? (100 * 365 * 24 * 60 * 60 * 1000) : (days * 24 * 60 * 60 * 1000);
        await db.ref(`users/${uname}`).update({ expiresAt: curExp + addMs, isActive: true });
        return bot.editMessageText(`✅ Added ${days} days to ${escapeMarkdown(uname)}.`, { chat_id: chatId, message_id: msgId, parse_mode: "Markdown" }).catch(()=>{});
      }
    }

    if (cmd === "remove") {
      await db.ref(`users/${arg1}`).update({ expiresAt: 0, isActive: false });
      return bot.editMessageText(`❌ Deactivated ${escapeMarkdown(arg1)}.`, { chat_id: chatId, message_id: msgId, parse_mode: "Markdown" }).catch(()=>{});
    }

    if (cmd === "cmd" && arg1 === "admin_pending") {
      const snap = await db.ref("pendingOrders").once("value");
      const inline_keyboard = [];
      for (const [orderId, data] of Object.entries(snap.val() || {})) {
        if (data.status === "pending") {
          inline_keyboard.push([
            { text: `✅ Approve ${data.username}`, callback_data: `approve|${orderId}` },
            { text: `❌ Reject`, callback_data: `startreject|${orderId}` }
          ]);
        }
      }
      inline_keyboard.push([{ text: "🔙 Back", callback_data: "cmd|admin_dash" }]);
      if (inline_keyboard.length === 1) return bot.sendMessage(chatId, "📭 No pending orders.").catch(()=>{});
      return bot.editMessageText("⏳ *Pending Orders:*", { chat_id: chatId, message_id: msgId, parse_mode: "Markdown", reply_markup: JSON.stringify({ inline_keyboard }) }).catch(()=>{});
    }

    if (cmd === "approve") {
      const orderId = arg1;
      const snap = await db.ref(`pendingOrders/${orderId}`).once("value");
      if (snap.exists() && snap.val().status === "pending") {
        const data = snap.val();
        await db.ref(`pendingOrders/${orderId}`).update({ status: "paid_manually" });
        const userSnap = await db.ref(`users/${data.username}`).once("value");
        const curExp = (userSnap.exists() && userSnap.val().expiresAt > Date.now()) ? userSnap.val().expiresAt : Date.now();
        await db.ref(`users/${data.username}`).update({ expiresAt: curExp + (data.days * 86400000), isActive: true, chatId: data.chatId });
        
        sendDetailedReceipt(data.chatId, orderId, data, "Manual Approval by Staff");
        return bot.editMessageText(`✅ Approved order ${orderId}.`, { chat_id: chatId, message_id: msgId }).catch(()=>{});
      }
    }

    if (cmd === "startreject") {
      userStates[chatId] = { step: "rejecting_order", targetOrderId: arg1 };
      return bot.sendMessage(chatId, `❌ Rejecting order \`${arg1}\`.\nType the reason (e.g. 'Amount too low'):`, { parse_mode: "Markdown" }).catch(()=>{});
    }

    if (cmd === "admininitchat") {
      const tId = arg1;
      activeSupportChats.add(parseInt(tId));
      userStates[chatId] = { step: "replying", targetId: tId };
      bot.sendMessage(tId, "🎧 *A Support Agent has joined the chat. How can I help you today?*", { parse_mode: "Markdown" }).catch(()=>{});
      return bot.sendMessage(chatId, `💬 Chat opened. Type your message:`).catch(()=>{});
    }

    if (cmd === "reply") {
      userStates[chatId] = { step: "replying", targetId: arg1 };
      return bot.sendMessage(chatId, `✏️ Type reply:`).catch(()=>{});
    }

    if (cmd === "endchat") {
      activeSupportChats.delete(parseInt(arg1));
      bot.sendMessage(arg1, "✅ *The Support Agent has ended the chat.* If you need more help, please open a new ticket.", { parse_mode: "Markdown", reply_markup: JSON.stringify({inline_keyboard:[[{text:"🔙 Return to Menu", callback_data:"cmd|menu_main"}]]}) }).catch(()=>{});
      return bot.sendMessage(chatId, `✅ Chat closed.`).catch(()=>{});
    }

    if (cmd === "cmd" && arg1 === "admin_dash") {
      bot.deleteMessage(chatId, msgId).catch(()=>{});
      return bot.sendMessage(chatId, "Type /admin to reopen.").catch(()=>{});
    }
  }

  // --- USER ACTIONS ---
  if (cmd === "cmd" && arg1 === "menu_main") {
    bot.deleteMessage(chatId, msgId).catch(()=>{});
    return sendMainMenu(chatId, userStates[chatId].lang);
  }

  if (cmd === "lang") {
    userStates[chatId].lang = arg1;
    bot.deleteMessage(chatId, msgId).catch(()=>{});
    return sendMainMenu(chatId, userStates[chatId].lang);
  }

  if (cmd === "cmd" && arg1 === "menu_free_trial") {
    userStates[chatId].step = "awaiting_free_username";
    return bot.sendMessage(chatId, "🎁 *Claim Free Trial*\n\nType your exact *Stake Username* below:", { parse_mode: "Markdown", reply_markup: JSON.stringify({inline_keyboard:[[{text:"🔙 Cancel", callback_data:"cmd|menu_main"}]]}) }).catch(()=>{});
  }

  if (cmd === "cmd" && arg1 === "my_orders") {
    const snap = await db.ref("pendingOrders").orderByChild("chatId").equalTo(chatId).once("value");
    let text = "📜 *Your Recent Orders:*\n\n";
    if (!snap.exists()) {
       text += "You have no order history.";
    } else {
       snap.forEach(child => {
          const o = child.val();
          const icon = (o.status === "paid" || o.status === "paid_manually") ? "✅" : o.status === "rejected" ? "❌" : "⏳";
          text += `${icon} *${child.key}* - ${o.expectedAmount} ${o.network} (${o.status})\n`;
       });
    }
    return bot.sendMessage(chatId, text, { parse_mode: "Markdown", reply_markup: JSON.stringify({inline_keyboard:[[{text:"🔙 Back", callback_data:"cmd|menu_main"}]]}) }).catch(()=>{});
  }

  if (cmd === "cmd" && arg1 === "menu_buy") {
    bot.deleteMessage(chatId, msgId).catch(()=>{});
    let caption = "🛒 *Select a Premium Plan:*\n\n";
    if (globalSettings.discount > 0) caption = `🎉 *${globalSettings.discount}% MEGA DISCOUNT ACTIVE* 🎉\n\n`;

    const opts = { reply_markup: JSON.stringify({ inline_keyboard: [
      [{ text: `💎 1 Day - $${getDiscountedPrice(1)}`, callback_data: `plan|1|${getDiscountedPrice(1)}` }, { text: `💎 7 Days - $${getDiscountedPrice(7)}`, callback_data: `plan|7|${getDiscountedPrice(7)}` }],
      [{ text: `💎 15 Days - $${getDiscountedPrice(15)}`, callback_data: `plan|15|${getDiscountedPrice(15)}` }, { text: `👑 30 Days - $${getDiscountedPrice(30)}`, callback_data: `plan|30|${getDiscountedPrice(30)}` }],
      [{ text: `🔥 Lifetime - $${getDiscountedPrice(9999)}`, callback_data: `plan|9999|${getDiscountedPrice(9999)}` }],
      [{ text: "🔙 Back", callback_data: "cmd|menu_main" }]
    ]})};
    return bot.sendMessage(chatId, caption, { reply_markup: opts.reply_markup, parse_mode: "Markdown" }).catch(()=>{});
  }

  if (cmd === "cmd" && arg1 === "menu_profile") {
    const snap = await db.ref("users").orderByChild("chatId").equalTo(chatId).once("value");
    if (snap.exists()) {
      const uName = Object.keys(snap.val())[0];
      const userData = Object.values(snap.val())[0];
      if (userData.expiresAt > Date.now()) {
        const days = Math.floor((userData.expiresAt - Date.now()) / 86400000);
        return bot.sendMessage(chatId, `👤 *Profile:* \`${escapeMarkdown(uName)}\`\n🟢 *Status:* Active\n⏳ *Time Left:* ${days} Days`, { parse_mode: "Markdown", reply_markup: JSON.stringify({inline_keyboard:[[{text:"🔙 Back", callback_data:"cmd|menu_main"}]]}) }).catch(()=>{});
      }
    }
    return bot.sendMessage(chatId, "🔴 *Status:* Inactive. Click /menu to buy.", { parse_mode: "Markdown" }).catch(()=>{});
  }

  if (cmd === "plan") {
    const days = arg1, price = arg2;
    if (parseFloat(price) === 0) {
      userStates[chatId] = { step: "awaiting_free_username_100", days: parseFloat(days) };
      return bot.editMessageText(`🎉 *100% FREE PROMO!*\nType your exact *Stake Username* below:`, { chat_id: chatId, message_id: msgId, parse_mode: "Markdown" }).catch(()=>{});
    }

    userStates[chatId] = { ...userStates[chatId], step: "choosing_crypto", days: parseFloat(days), price: parseFloat(price) };
    const kb = { reply_markup: JSON.stringify({ inline_keyboard: [
      [{ text: "💵 USDT (BEP20 - Binance Smart Chain)", callback_data: "crypto|USDT-BEP20" }],
      [{ text: "💵 USDT (TRC20 - Tron Network)", callback_data: "crypto|USDT-TRC20" }],
      [{ text: "🪙 Bitcoin (BTC)", callback_data: "crypto|BTC" }],
      [{ text: "🔙 Back", callback_data: "cmd|menu_buy" }]
    ]})};
    return bot.editMessageText(`📦 *Plan:* ${days == 9999 ? 'Lifetime' : days + ' Days'}\n💵 *Total Price:* $${price}\n\nSelect network:`, { chat_id: chatId, message_id: msgId, reply_markup: kb.reply_markup, parse_mode: "Markdown" }).catch(()=>{});
  }

  if (cmd === "crypto") {
    userStates[chatId].network = arg1;
    userStates[chatId].step = "awaiting_username";
    return bot.editMessageText(`Type your exact *Stake Username* below:`, { chat_id: chatId, message_id: msgId, parse_mode: "Markdown", reply_markup: JSON.stringify({inline_keyboard:[[{text:"🔙 Cancel", callback_data:"cmd|menu_main"}]]}) }).catch(()=>{});
  }

  if (cmd === "cmd" && arg1 === "support_req") {
    activeSupportChats.add(chatId);
    getAllStaff().forEach(id => bot.sendMessage(id, `🔔 User \`${chatId}\` requested Live Support.`, { parse_mode: "Markdown" }).catch(()=>{}));
    bot.deleteMessage(chatId, msgId).catch(()=>{});
    return bot.sendMessage(chatId, `🎧 *Live Support Ticket Created*\nA Support Agent will reply here shortly. Please describe your issue.`, { parse_mode: "Markdown" }).catch(()=>{});
  }
});

// ==========================================
// 8. MESSAGE ROUTER
// ==========================================
bot.on("message", async (msg) => {
  const chatId = msg.chat.id;
  const text = msg.text || msg.caption || ""; 
  
  if (!userStates[chatId]) userStates[chatId] = { step: "none", lang: "en" };
  const state = userStates[chatId];
  
  if (text.startsWith("/")) {
      if (text === "/menu" || text === "/start") activeSupportChats.delete(chatId);
      return; 
  }

  // --- STAFF SPECIAL STATES ---
  if (isStaff(chatId)) {

    if (isAdmin(chatId) && state.step === "awaiting_custom_discount") {
      const val = parseInt(text.trim());
      if (isNaN(val)) return bot.sendMessage(chatId, "❌ Please type a number.").catch(()=>{});
      await db.ref("settings/discount").set(val);
      userStates[chatId].step = "none";
      return bot.sendMessage(chatId, `✅ Custom discount set to ${val}%`).catch(()=>{});
    }

    if (state.step === "awaiting_custom_days") {
      const days = parseInt(text.trim());
      if (isNaN(days)) return bot.sendMessage(chatId, "❌ Please type a valid number.").catch(()=>{});
      const uname = state.targetUname;
      const snap = await db.ref(`users/${uname}`).once("value");
      if (snap.exists()) {
        const curExp = snap.val().expiresAt > Date.now() ? snap.val().expiresAt : Date.now();
        await db.ref(`users/${uname}`).update({ expiresAt: curExp + (days * 86400000), isActive: true });
        userStates[chatId].step = "none";
        return bot.sendMessage(chatId, `✅ Added ${days} custom days to ${escapeMarkdown(uname)}.`).catch(()=>{});
      }
    }

    if (isAdmin(chatId) && state.step === "broadcasting") {
      if (text.toLowerCase() === "/cancel") {
        userStates[chatId].step = "none";
        return bot.sendMessage(chatId, "Broadcast cancelled.").catch(()=>{});
      }
      bot.sendMessage(chatId, "⏳ Sending broadcast...").catch(()=>{});
      const snap = await db.ref("all_chat_ids").once("value");
      for (const uid of Object.keys(snap.val() || {})) {
        if (!isStaff(uid)) {
          if (msg.photo) {
            bot.sendPhoto(uid, msg.photo[msg.photo.length - 1].file_id, { caption: `📢 *Announcement:*\n\n${escapeMarkdown(text)}`, parse_mode: "Markdown" }).catch(()=>{});
          } else {
            bot.sendMessage(uid, `📢 *Announcement:*\n\n${escapeMarkdown(text)}`, { parse_mode: "Markdown" }).catch(()=>{});
          }
        }
      }
      userStates[chatId].step = "none";
      return bot.sendMessage(chatId, `✅ Broadcast completed.`).catch(()=>{});
    }

    if (state.step === "rejecting_order" && state.targetOrderId) {
      const orderId = state.targetOrderId;
      const snap = await db.ref(`pendingOrders/${orderId}`).once("value");
      if (snap.exists()) {
        const data = snap.val();
        await db.ref(`pendingOrders/${orderId}`).update({ status: "rejected", rejectReason: text });
        bot.sendMessage(data.chatId, `❌ *Order ${orderId} Canceled*\n\nAdmin Note: *${escapeMarkdown(text)}*`, { parse_mode: "Markdown", reply_markup: JSON.stringify({ inline_keyboard: [getSupportButton()] }) }).catch(()=>{});
        bot.sendMessage(chatId, `✅ Order rejected.`).catch(()=>{});
      }
      userStates[chatId] = { step: "none", targetOrderId: null };
      return;
    }

    if (state.step === "replying" && state.targetId) {
      if (msg.photo) {
          bot.sendPhoto(state.targetId, msg.photo[msg.photo.length - 1].file_id, { caption: `🎧 *Agent:* ${escapeMarkdown(text)}`, parse_mode: "Markdown" }).catch(()=>{});
      } else {
          bot.sendMessage(state.targetId, `🎧 *Agent:* ${escapeMarkdown(text)}`, { parse_mode: "Markdown" }).catch(()=>{});
      }
      bot.sendMessage(chatId, "✅ Reply sent.").catch(()=>{});
      userStates[chatId] = { step: "none", targetId: null };
      return;
    }
  }

  // --- USER LIVE SUPPORT TUNNEL ---
  if (activeSupportChats.has(chatId) && !isStaff(chatId)) {
    getAllStaff().forEach(id => {
       bot.forwardMessage(id, chatId, msg.message_id).catch(()=>{});
       const opts = { reply_markup: JSON.stringify({ inline_keyboard: [[{ text: "✍️ Reply", callback_data: `reply|${chatId}` }, { text: "❌ End", callback_data: `endchat|${chatId}` }]] })};
       bot.sendMessage(id, `⬆️ *From User:* \`${chatId}\``, { parse_mode: "Markdown", ...opts }).catch(()=>{});
    });
    return;
  }

  // --- FREE TRIAL ---
  if (state.step === "awaiting_free_username") {
    const username = text.trim();
    const snap = await db.ref(`users/${username}`).once("value");
    if (snap.exists() && snap.val().hasClaimedFree) {
      bot.sendMessage(chatId, "❌ You already claimed a free trial.", { parse_mode: "Markdown" }).catch(()=>{});
    } else {
      await db.ref(`users/${username}`).update({ expiresAt: Date.now() + 86400000, isActive: true, chatId: chatId, hasClaimedFree: true });
      bot.sendMessage(chatId, `🎉 *FREE TRIAL ACTIVATED for 24H!*`, { parse_mode: "Markdown" }).catch(()=>{});
    }
    state.step = "none";
    return;
  }

  if (state.step === "awaiting_free_username_100") {
    const username = text.trim();
    const newExp = Date.now() + (state.days * 24 * 60 * 60 * 1000);
    await db.ref(`users/${username}`).update({ expiresAt: newExp, isActive: true, chatId: chatId });
    bot.sendMessage(chatId, `🎉 *100% FREE PROMO ACTIVATED!*\n\nYour account \`${escapeMarkdown(username)}\` is now active!`, { parse_mode: "Markdown" }).catch(()=>{});
    state.step = "none";
    return;
  }

  // --- INVOICE GENERATOR ---
  if (state.step === "awaiting_username") {
    const username = text.trim();
    const expectedAmount = await generateUniqueAmount(state.price);
    const orderId = "ORD-" + Math.floor(Math.random() * 1000000);
    
    await db.ref(`pendingOrders/${orderId}`).set({
      chatId, username, expectedAmount, network: state.network, days: state.days, status: "pending", timestamp: Date.now()
    });

    const invoice = `🏦 *SECURE INVOICE*\n\n` +
                    `👤 *Username:* \`${escapeMarkdown(username)}\`\n🔖 *Order ID:* \`${orderId}\`\n🌐 *Network:* *${state.network}*\n\n` +
                    `⚠️ Send EXACTLY:\n\`${expectedAmount}\`\n\nTo address:\n\`${WALLETS[state.network]}\`\n\n` +
                    `⏳ *PLEASE WAIT:* The scanner will auto-activate you. If delayed, use the support button below.`;

    await bot.sendPhoto(chatId, IMAGES.payment, { caption: invoice, parse_mode: "Markdown", reply_markup: JSON.stringify({ inline_keyboard: [getSupportButton()] }) }).catch(()=>{});
    state.step = "none";
    return;
  }

  // --- AI FALLBACK ---
  if (!isStaff(chatId) && text) {
    bot.sendChatAction(chatId, "typing").catch(()=>{});
    const aiReply = await getAIResponse(text, state.lang, chatId);
    const opts = { reply_markup: JSON.stringify({ inline_keyboard: [getSupportButton()] }) };
    bot.sendMessage(chatId, aiReply, opts).catch(()=>{});
  }
});
