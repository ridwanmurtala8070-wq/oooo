// @ts-nocheck
// @ts-nocheck
// @ts-nocheck
import { groupBindings } from "../shared/schema";
import TelegramBot from 'node-telegram-bot-api';
import { storage } from './storage';
import { log } from "./index";
import { Keypair, Connection, PublicKey, Transaction, SystemProgram } from "@solana/web3.js";
import bs58 from "bs58";
import axios from "axios";
import { eq, and, or } from "drizzle-orm";
import { db } from "./db";
// perform a simple web search using DuckDuckGo Instant Answer API (no key required)
export async function searchWeb(query) {
    try {
        const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
        const res = await axios.get(url, { timeout: 5000 });
        const data = res.data;
        const results = [];
        if (data.AbstractText) {
            results.push(data.AbstractText);
        }
        if (Array.isArray(data.RelatedTopics)) {
            for (const topic of data.RelatedTopics.slice(0, 3)) {
                if (topic.Text)
                    results.push(topic.Text);
                else if (topic.Topics) {
                    topic.Topics.slice(0, 1).forEach((t) => t.Text && results.push(t.Text));
                }
            }
        }
        return results.slice(0, 3).map(r => r.replace(/\n/g, ' '));
    }
    catch (e) {
        return [];
    }
}
export let telegramBotInstance = null;
// track conversation history per chat to support follow-ups
const conversationHistory = new Map();
function addToHistory(chatId, role, content) {
    const key = chatId.toString();
    const hist = conversationHistory.get(key) || [];
    hist.push({ role, content });
    if (hist.length > 12)
        hist.splice(0, hist.length - 12);
    conversationHistory.set(key, hist);
}
function getHistory(chatId) {
    return conversationHistory.get(chatId.toString()) || [];
}
// normalize user-supplied pair formats (BTCUSD, btc/usdt, EURUSD etc)
function normalizePair(input) {
    if (!input)
        return null;
    let s = input.trim().toUpperCase().replace(/[^A-Z0-9\/]/g, '');
    if (s.includes('/'))
        return s;
    // handle 6+ character pairs by splitting last 3 or 4 letters
    const commonQuotes = ['USDT', 'USDC', 'USD', 'EUR', 'BTC', 'ETH', 'JPY', 'GBP', 'AUD', 'CAD', 'CHF', 'NZD'];
    for (const q of commonQuotes) {
        if (s.endsWith(q) && s.length > q.length) {
            const base = s.slice(0, s.length - q.length);
            return `${base}/${q}`;
        }
    }
    if (s.length === 6) {
        return `${s.slice(0, 3)}/${s.slice(3)}`;
    }
    return null;
}
export function getTelegramBot() {
    return telegramBotInstance;
}
export function setupTelegramBot() {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) {
        log("TELEGRAM_BOT_TOKEN is missing. Bot will not start.", "telegram");
        return;
    }
    const rpcUrl = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
    log("Initializing Telegram bot...", "telegram");
    if (telegramBotInstance) {
        log("Existing bot instance found, stopping polling...", "telegram");
        telegramBotInstance.stopPolling();
    }
    const bot = new TelegramBot(token, {
        polling: {
            interval: 1000,
            autoStart: true,
            params: {
                timeout: 10
            }
        }
    });
    telegramBotInstance = bot;
    const ensureUser = async (msg) => {
        const id = msg.from?.id.toString();
        if (!id)
            return null;
        const existingUser = await storage.getUser(id);
        if (existingUser)
            return existingUser;
        const user = await storage.upsertUser({
            id,
            username: msg.from?.username || null,
            firstName: msg.from?.first_name || null,
            isMainnet: true
        });
        // Check if user already has wallets before creating a new one
        const existingWallets = await storage.getWallets(id);
        if (existingWallets.length === 0) {
            const keypair = Keypair.generate();
            await storage.createWallet({
                userId: id,
                publicKey: keypair.publicKey.toString(),
                privateKey: bs58.encode(keypair.secretKey),
                label: "Main Wallet",
                isMainnet: true,
                isActive: true,
                balance: "0"
            });
        }
        return user;
    };
    const sendTokenOverview = async (chatId, mint, messageId, threadId) => {
        try {
            // search first to allow any network (solana, ethereum, bsc, etc)
            let pair = null;
            try {
                const searchRes = await axios.get(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(mint)}`);
                const searchData = searchRes.data;
                if (searchData.pairs && searchData.pairs.length > 0) {
                    pair = searchData.pairs[0];
                }
            }
            catch { }
            if (!pair) {
                const response = await axios.get(`https://api.dexscreener.com/latest/dex/tokens/${mint}`);
                const data = response.data;
                pair = data.pairs?.[0];
            }
            if (!pair) {
                bot.sendMessage(chatId, "❌ <b>Token not found on DexScreener.</b>", { parse_mode: 'HTML', message_thread_id: threadId });
                return;
            }
            const name = pair.baseToken?.name || pair.name || 'Unknown';
            const symbol = pair.baseToken?.symbol || pair.symbol || 'N/A';
            const price = pair.priceUsd ? `$${parseFloat(pair.priceUsd).toFixed(6)}` : "N/A";
            const mcap = pair.fdv ? `$${pair.fdv.toLocaleString()}` : "N/A";
            const liq = pair.liquidity?.usd ? `$${pair.liquidity.usd.toLocaleString()}` : "N/A";
            const vol = pair.volume?.h24 ? `$${pair.volume.h24.toLocaleString()}` : "N/A";
            const buys = pair.txns?.h24?.buys || 0;
            const sells = pair.txns?.h24?.sells || 0;
            const change = pair.priceChange?.h24 ? `${pair.priceChange.h24 > 0 ? '+' : ''}${pair.priceChange.h24}%` : "0%";
            const chartUrl = pair.url || `https://dexscreener.com/${(pair.chainId || 'solana')}/${mint}`;
            const message = `🧪 <b>Token Overview</b>\n\n` +
                `📛 Name: ${name}\n` +
                `💊 Symbol: $${symbol}\n` +
                `🔗 Contract/Mint: <code>${mint}</code>\n` +
                `🌐 Network: ${(pair.chainId || 'unknown').toUpperCase()}\n\n` +
                `📊 <b>Market</b>\n` +
                `• Price: ${price}\n` +
                `• Market Cap: ${mcap}\n` +
                `• Liquidity: ${liq}\n` +
                `• Volume (24h): ${vol}\n\n` +
                `📈 <b>Activity (24h)</b>\n` +
                `• Buys: ${buys}\n` +
                `• Sells: ${sells}\n` +
                `• Change: ${change}\n\n` +
                `🌐 <b>Chart</b>\n` +
                `${chartUrl}\n\n` +
                `⚠️ <i>This is not financial advice.</i>`;
            const keyboard = [
                [{ text: "🤖 AI Analysis", callback_data: `ai_analyze_${mint}` }],
                [{ text: "🔄 Refresh", callback_data: `refresh_overview_${mint}` }]
            ];
            if (messageId) {
                try {
                    await bot.editMessageText(message, { chat_id: chatId, message_id: messageId, parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } });
                }
                catch (e) {
                    if (!e.message.includes("message is not modified"))
                        throw e;
                }
            }
            else {
                bot.sendMessage(chatId, message, { parse_mode: 'HTML', message_thread_id: threadId, reply_markup: { inline_keyboard: keyboard } });
            }
        }
        catch (e) {
            log(`Error fetching token overview: ${e.message}`, "telegram");
            bot.sendMessage(chatId, "❌ <b>Error fetching token data.</b>", { parse_mode: 'HTML' });
        }
    };
    const executeAiReasoning = async (chatId, mint) => {
        bot.sendMessage(chatId, "🤖 <b>Performing Deep On-Chain Analysis...</b>", { parse_mode: 'HTML' });
        try {
            // search first to allow any network
            let pair = null;
            try {
                const searchRes = await axios.get(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(mint)}`);
                const searchData = searchRes.data;
                if (searchData.pairs && searchData.pairs.length > 0) {
                    pair = searchData.pairs[0];
                }
            }
            catch { }
            if (!pair) {
                const response = await axios.get(`https://api.dexscreener.com/latest/dex/tokens/${mint}`);
                const data = response.data;
                pair = data.pairs?.[0];
            }
            if (!pair)
                throw new Error("Token data not found.");
            const name = pair.baseToken?.name || 'Unknown';
            const symbol = pair.baseToken?.symbol || 'N/A';
            const price = parseFloat(pair.priceUsd || "0") || 0;
            const fdv = parseFloat(pair.fdv || "0") || 0;
            const liquidity = parseFloat(pair.liquidity?.usd || "0") || 0;
            const volume24h = parseFloat(pair.volume?.h24 || "0") || 0;
            const buys24h = pair.txns?.h24?.buys || 0;
            const sells24h = pair.txns?.h24?.sells || 0;
            const priceChange24h = pair.priceChange?.h24 || 0;
            const pairCreatedAt = pair.pairCreatedAt || 0;
            const ageHours = pairCreatedAt ? Math.round((Date.now() - pairCreatedAt) / 3600000) : 0;
            // detect holder concentration (risk indicator)
            const holderRisk = liquidity > 0 ? (liquidity / (fdv || 1)) : 0;
            const buyPressure = buys24h + sells24h > 0 ? ((buys24h - sells24h) / (buys24h + sells24h)) * 100 : 0;
            const volatility = Math.abs(priceChange24h);
            const liquidityQuality = volume24h > 0 && liquidity > 0 ? (volume24h / liquidity * 100).toFixed(2) : "N/A";
            // fetch web/social signals
            const searchCtx = await searchWeb(`${name} ${symbol} token crypto`).catch(() => []);
            const twitterSearch = await searchWeb(`${symbol} twitter trends crypto`).catch(() => []);
            const communitySearch = await searchWeb(`${symbol} telegram community holders`).catch(() => []);
            const enrichedData = JSON.stringify({
                name, symbol,
                price: price.toFixed(8),
                marketCap: fdv,
                liquidity,
                volume24h,
                buys24h, sells24h,
                buyPressure: buyPressure.toFixed(2),
                priceChange24h,
                volatility,
                ageHours,
                liquidityQuality,
                holderConcentration: holderRisk.toFixed(4),
                chain: pair.chainId || 'unknown'
            });
            const aiModule = await import("./signals-worker");
            if (!aiModule.openRouterClient && !aiModule.aiMockMode) {
                await aiModule.initAI();
            }
            if (aiModule.aiMockMode) {
                const mockResponse = aiModule.mockAiResponse('reasoning');
                bot.sendMessage(chatId, mockResponse, { parse_mode: 'HTML' });
                return;
            }
            if (!aiModule.openRouterClient)
                throw new Error("AI Client not initialized.");
            const aiMessages = [
                {
                    role: "system",
                    content: `You are an expert crypto analyst specializing in deep on-chain research. Analyze the token and provide:

🔍 DEEP ON-CHAIN ANALYTICS
• Smart Wallet Tracking: Identify if whales are accumulating or distributing
• Liquidity Quality: Pool size, volume-to-liquidity ratio, holder distribution risk
• Transaction Pressure: Buy vs sell ratio, volume trends

📊 SOCIAL SENTIMENT & HYPE
• Community Strength: Twitter/Telegram engagement indicators
• Trend Status: Is this trending on Dexscreener/Birdeye?
• Holder Growth: Active traders vs long-term holders

🛡️ RISK ASSESSMENT
• Formation Age: New vs established (rug-risk increases for < 24h old)
• Liquidity Concentration: Top holder % indicates pump-and-dump risk
• Price Volatility: Extreme swings = manipulation risk

Format response as:
🤖 DEEP ANALYSIS: [NAME] ($[SYMBOL])

⛓️ ON-CHAIN METRICS:
• Liquidity Quality: [Score]
• Whale Activity: [Status]
• Buy/Sell Pressure: [Ratio]

📱 SOCIAL SENTIMENT:
• Community Hype: [Level]
• Trending Status: [Yes/No]
• Growth Signal: [Positive/Negative]

⚠️ RISK LEVEL: [CRITICAL/HIGH/MEDIUM/LOW]
• Key Risks: [List 2-3]
• Safe Entry: [Yes/No] Why: [Brief]

💡 VERDICT: [1-2 sentence conclusion]`
                }
            ];
            if (searchCtx.length)
                aiMessages.push({ role: 'user', content: `Token research results:\n${searchCtx.join('\n')}` });
            if (twitterSearch.length)
                aiMessages.push({ role: 'user', content: `Twitter/X trends:\n${twitterSearch.join('\n')}` });
            if (communitySearch.length)
                aiMessages.push({ role: 'user', content: `Community signals:\n${communitySearch.join('\n')}` });
            aiMessages.push({ role: 'user', content: `On-chain data: ${enrichedData}` });
            const aiResponse = await aiModule.openRouterClient.chat.completions.create({
                model: "anthropic/claude-3.5-sonnet",
                messages: aiMessages,
                max_tokens: 1200
            });
            const reasoning = aiResponse.choices[0].message.content;
            // Sanitize for Telegram HTML
            const cleanReasoning = reasoning
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;').replace(/>/g, '&gt;')
                .replace(/&lt;b&gt;/g, '<b>')
                .replace(/&lt;\/b&gt;/g, '</b>')
                .replace(/&lt;i&gt;/g, '<i>')
                .replace(/&lt;\/i&gt;/g, '</i>')
                .replace(/&lt;code&gt;/g, '<code>')
                .replace(/&lt;\/code&gt;/g, '</code>')
                .replace(/[^\x20-\x7E\n\t<>&;]/g, '')
                .slice(0, 4096);
            bot.sendMessage(chatId, cleanReasoning, { parse_mode: 'HTML' });
        }
        catch (e) {
            log(`AI reasoning error: ${e.message} ${JSON.stringify(e.response?.data)}`, "telegram");
            const aiModule = await import("./signals-worker");
            if (aiModule.aiMockMode && e.response?.status !== 401) {
                // Already handled above, just log
                return;
            }
            if (e.response?.status === 401) {
                bot.sendMessage(chatId, `❌ <b>AI Authentication Error:</b> please check your API key configuration.`, { parse_mode: 'HTML' });
            }
            else {
                bot.sendMessage(chatId, `❌ <b>AI Reasoning Failed:</b> ${e.message}`, { parse_mode: 'HTML' });
            }
        }
    };
    async function sendMainMenu(chatId, userId, messageId) {
        const activeWallet = await storage.getActiveWallet(userId);
        let balance = "0.000";
        if (activeWallet) {
            try {
                const connection = new Connection(rpcUrl, "confirmed");
                const bal = await connection.getBalance(new PublicKey(activeWallet.publicKey));
                balance = (bal / 1e9).toFixed(3);
                await storage.updateWalletBalance(activeWallet.id, balance);
            }
            catch (e) {
                log(`Failed to fetch real-time balance for ${activeWallet.publicKey}: ${e}`, "telegram");
                balance = activeWallet.balance || "0.000";
            }
        }
        const header = `🚀 <b>Welcome to Coin Hunter Bot</b>\n\n` +
            `The most advanced Smart Money Concepts trading terminal on Solana.\n\n` +
            `Wallet: <code>${activeWallet?.publicKey || 'None'}</code> (Tap to copy)\n` +
            `Active Balance: <b>${balance} SOL</b>\n\n` +
            `Quick Commands:\n` +
            `• /p [pair] - Quick price lookup\n` +
            `• /ai [query] - Ask the AI specialist\n` +
            `• /settings - Configure Bot\n` +
            `• /history - View trade history`;
        const keyboard = [
            [{ text: "🔄 Refresh", callback_data: "main_menu_refresh" }],
            [{ text: "📜 History", callback_data: "menu_history" }, { text: "⚙️ Settings", callback_data: "menu_settings" }]
        ];
        if (messageId) {
            try {
                await bot.editMessageText(header, { chat_id: chatId, message_id: messageId, parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } });
            }
            catch (e) {
                if (!e.message.includes("message is not modified"))
                    throw e;
            }
        }
        else {
            bot.sendMessage(chatId, header, { parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } });
        }
    }
    bot.on('message', async (msg) => {
        log(`Received message from ${msg.from?.username} (${msg.from?.id}): ${msg.text}`, "telegram");
        const chatId = msg.chat.id;
        const userId = msg.from?.id?.toString();
        if (!userId)
            return;
        const now = Math.floor(Date.now() / 1000);
        if (msg.date && (now - msg.date > 30))
            return;
        try {
            await ensureUser(msg);
            const isPrivate = msg.chat.type === 'private';
            // Check for AI lane restriction in groups
            const checkAiLane = async () => {
                if (isPrivate)
                    return true;
                // Find if there is ANY AI binding for this group
                const aiBinding = await db.select().from(groupBindings).where(and(eq(groupBindings.groupId, chatId.toString()), eq(groupBindings.market, "ai"))).limit(1);
                if (aiBinding.length === 0) {
                    // If no AI lane is bound at all to this group, we shouldn't respond to AI commands in this group
                    log(`AI command blocked: Group ${chatId} has no AI lane bound.`, "telegram");
                    return false;
                }
                const currentTopic = msg.message_thread_id?.toString() || null;
                // If the AI market is bound to a specific topic, restrict commands strictly to it
                if (aiBinding[0].topicId !== currentTopic) {
                    bot.sendMessage(chatId, `⚠️ <b>Action Restricted</b>\n\nPlease use the designated <b>AI Analysis</b> topic for this request.`, {
                        parse_mode: 'HTML',
                        message_thread_id: msg.message_thread_id
                    });
                    return false;
                }
                return true;
            };
            // check command limit unless in premium group
            const checkCommandLimit = async () => {
                const premiumId = process.env.PREMIUM_GROUP_ID;
                if (premiumId && chatId.toString() === premiumId)
                    return true;
                const count = await storage.getCommandCountToday(userId);
                if (count >= 3) {
                    bot.sendMessage(chatId, `⚠️ <b>Daily limit reached</b> – you have used 3 commands today. Upgrade for unlimited access:\n\n<code>https://t.me/onlysubsbot?start=mTVmGRKJjehzHMqZCnxkU</code>`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                    return false;
                }
                await storage.recordCommandUse(userId);
                return true;
            };
            // Define /p or /price command for quick price lookup
            if (msg.text?.match(/^\/(p|price)\s+/)) {
                if (!(await checkCommandLimit()))
                    return;
                const parts = msg.text.trim().split(/\s+/);
                const raw = parts[1];
                const normalized = normalizePair(raw || '');
                if (!normalized) {
                    bot.sendMessage(chatId, "❌ Please provide a valid trading pair, e.g. <code>/p BTC/USDT</code>", { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                    return;
                }
                bot.sendMessage(chatId, `🔄 Fetching price for <b>${normalized}</b>...`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                const { fetchPriceData } = await import("./price-service");
                try {
                    const data = await fetchPriceData(normalized);
                    if (!data) {
                        bot.sendMessage(chatId, `❌ Could not fetch price for <b>${normalized}</b>.`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                    }
                    else {
                        const num = parseFloat(data.price);
                        const formatted = isNaN(num) ? data.price : num.toLocaleString('en-US', { maximumFractionDigits: 8 });
                        bot.sendMessage(chatId, `💱 <b>Price for ${normalized}</b>\n${formatted} ${data.quote} (source: ${data.source})`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                    }
                }
                catch (err) {
                    bot.sendMessage(chatId, `❌ Error fetching price: ${err.message}`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                }
                return;
            }
            // Support photo upload with /ai caption for image analysis
            if (msg.photo && msg.caption?.startsWith('/ai')) {
                if (!(await checkAiLane()))
                    return;
                if (!(await checkCommandLimit()))
                    return;
                const query = msg.caption.slice(3).trim();
                const photo = msg.photo[msg.photo.length - 1];
                const fileLink = await bot.getFileLink(photo.file_id);
                bot.sendMessage(chatId, "🤖 <b>Analyzing chart image...</b>", { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                try {
                    const aiModule = await import("./ai");
                    const ai = aiModule.default || aiModule;
                    // Extract trading pair from image (optional - will analyze anyway)
                    let detected = null;
                    try {
                        detected = await ai.extractPairFromImage(fileLink);
                    }
                    catch (e) {
                        log(`Pair extraction failed: ${e}`, "telegram");
                    }
                    let pair = detected || query || "";
                    if (pair) {
                        const norm = normalizePair(pair);
                        if (norm)
                            pair = norm;
                    }
                    // Build analysis prompt - proceed with or without detected pair
                    let analysisQuery = query || "Analyze this trading chart";
                    if (pair) {
                        analysisQuery = `Analyze the chart for ${pair}. ${query}`;
                    }
                    // Store in conversation history
                    addToHistory(chatId.toString(), 'user', `[Image uploaded] ${analysisQuery}`);
                    // Get web context for the pair if detected
                    let webContext = "";
                    if (pair) {
                        const searchResults = await searchWeb(`${pair} technical analysis chart`).catch(() => []);
                        if (searchResults.length) {
                            webContext = `\n\n🌐 Market Context:\n${searchResults.map(r => `• ${r}`).join('\n')}`;
                        }
                    }
                    // Include image analysis in enriched query
                    const enrichedQuery = analysisQuery + webContext;
                    const aiModule2 = await import("./signals-worker");
                    if (!aiModule2.openRouterClient && !aiModule2.aiMockMode) {
                        await aiModule2.initAI();
                    }
                    if (aiModule2.aiMockMode) {
                        const mockResponse = aiModule2.mockAiResponse('default');
                        bot.sendMessage(chatId, mockResponse, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                        addToHistory(chatId.toString(), 'assistant', mockResponse);
                        return;
                    }
                    // Include conversation history
                    const history = getHistory(chatId.toString());
                    const messages = [
                        { role: "system", content: "You are an expert technical analyst specializing in chart pattern recognition. Analyze the provided chart image and explain key support/resistance levels, trend direction, entry/exit points, and risk/reward setup. Provide actionable insights." },
                        ...history
                    ];
                    // Add user message with image
                    messages.push({
                        role: 'user',
                        content: [
                            { type: 'text', text: enrichedQuery },
                            { type: 'image_url', image_url: { url: fileLink } }
                        ]
                    });
                    if (!aiModule2.openRouterClient) {
                        bot.sendMessage(chatId, "❌ AI service not available.", { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                        return;
                    }
                    const response = await aiModule2.openRouterClient.chat.completions.create({
                        model: "anthropic/claude-3.5-sonnet",
                        messages,
                        max_tokens: 1200
                    });
                    const answer = response.choices[0].message?.content || "No analysis available.";
                    bot.sendMessage(chatId, answer, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                    addToHistory(chatId.toString(), 'assistant', answer);
                }
                catch (e) {
                    log(`Image analysis error: ${e.message}`, "telegram");
                    bot.sendMessage(chatId, `❌ Image analysis failed: ${e.message}`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                }
                return;
            }
            // Define /ai command
            if (msg.text?.startsWith('/ai ')) {
                if (!(await checkAiLane()))
                    return;
                if (!(await checkCommandLimit()))
                    return;
                const query = msg.text.slice(4).trim();
                if (!query) {
                    bot.sendMessage(chatId, "❌ Please provide a query, e.g. <code>/ai Analyze BTC sentiment</code>", { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                    return;
                }
                // enforce topic restriction: only crypto/forex/web3 related
                if (!/(crypto|forex|web3|blockchain|token|pair|price|BTC|ETH|USD|EUR)/i.test(query)) {
                    bot.sendMessage(chatId, "❌ I can only respond to cryptocurrency, forex, web3 or related trading questions.", { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                    return;
                }
                bot.sendMessage(chatId, "🤖 <b>Processing AI Request...</b>", { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                const aiModule = await import("./signals-worker");
                if (!aiModule.openRouterClient && !aiModule.aiMockMode) {
                    await aiModule.initAI();
                }
                // allow both real API and mock mode
                if (!aiModule.openRouterClient && !aiModule.aiMockMode) {
                    bot.sendMessage(chatId, "❌ AI service not initialized.", { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                    return;
                }
                // try to enrich query with real price/indicator context and maintain conversation history
                let enrichedQuery = query;
                try {
                    // conversation memory tracking
                    addToHistory(chatId.toString(), 'user', query);
                    // perform web search to let AI 'browse'
                    const { searchWeb } = await import("./telegram");
                    const webResults = await searchWeb(query).catch(() => []);
                    if (webResults.length) {
                        enrichedQuery += `\n\n🌐 Web Search Results:\n` + webResults.map(r => `• ${r}`).join("\n");
                    }
                    const normalized = normalizePair(query);
                    if (normalized) {
                        const { fetchPriceData } = await import("./price-service");
                        const { generateTechnicalIndicators } = await import("./signals-worker");
                        const priceInfo = await fetchPriceData(normalized).catch(() => null);
                        if (priceInfo) {
                            const num = parseFloat(priceInfo.price);
                            const formatted = isNaN(num) ? priceInfo.price : num.toLocaleString('en-US', { maximumFractionDigits: 8 });
                            enrichedQuery += `\n\n💱 Price Data:\n- Current price for ${normalized}: ${formatted} ${priceInfo.quote}\n- Source: ${priceInfo.source}`;
                        }
                        // Add real technical indicators
                        const indicators = await generateTechnicalIndicators(normalized, priceInfo).catch(() => null);
                        if (indicators) {
                            enrichedQuery += `\n\n📊 Technical Indicators:\n` +
                                `- EMA(9): ${indicators.ema9}\n` +
                                `- EMA(21): ${indicators.ema21}\n` +
                                `- RSI(14): ${indicators.rsi}\n` +
                                `- MACD: ${indicators.macd}\n` +
                                `- Bollinger Bands: Upper=${indicators.bbUpper}, Middle=${indicators.bbMiddle}, Lower=${indicators.bbLower}\n` +
                                `- ATR: ${indicators.atr}\n` +
                                `- Supertrend: ${indicators.supertrend} (${indicators.supertrendDirection})\n` +
                                `- VWAP: ${indicators.vwap}\n` +
                                `- Ichimoku: Conversion=${indicators.ichimokuConversion}, Base=${indicators.ichimokuBase}`;
                        }
                    }
                }
                catch (e) {
                    log(`Error enriching AI query: ${e}`, "telegram");
                }
                // use mock AI only if real API is not available
                if (aiModule.aiMockMode) {
                    const mockResponse = aiModule.mockAiResponse('default');
                    bot.sendMessage(chatId, mockResponse, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                    return;
                }
                try {
                    // include conversation history after system prompt
                    const history = getHistory(chatId.toString());
                    const messages = [
                        { role: "system", content: "You are an elite institutional crypto and forex analyst using Smart Money Concepts (SMC). Provide premium analysis with high confidence technical reasoning." },
                        ...history
                    ];
                    messages.push({ role: 'user', content: enrichedQuery });
                    const response = await aiModule.openRouterClient.chat.completions.create({
                        model: "anthropic/claude-3.5-sonnet",
                        messages,
                        max_tokens: 1000
                    });
                    const answer = response.choices[0].message?.content || "No response.";
                    bot.sendMessage(chatId, answer, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                    addToHistory(chatId.toString(), 'assistant', answer);
                }
                catch (e) {
                    log(`AI chat error: ${e.message} ${JSON.stringify(e.response?.data)}`, "telegram");
                    if (e.response?.status === 401) {
                        // fallback to mock mode
                        const mockResponse = aiModule.mockAiResponse('default');
                        bot.sendMessage(chatId, mockResponse, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                    }
                    else {
                        bot.sendMessage(chatId, `❌ AI Error: ${e.message}`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                    }
                }
                return;
            }
            if (msg.text && msg.text.length && !msg.text.includes(' ')) {
                if (!(await checkAiLane()))
                    return;
                const candidate = msg.text.trim();
                let mint = null;
                // solana base58 (approx 32-44 chars, alphanumeric)
                if (/^[A-Za-z0-9]{32,44}$/.test(candidate)) {
                    try {
                        new PublicKey(candidate);
                        mint = candidate;
                    }
                    catch { }
                }
                // ethereum/bsc style
                if (!mint && /^0x[a-fA-F0-9]{40}$/.test(candidate)) {
                    mint = candidate;
                }
                if (mint) {
                    await sendTokenOverview(chatId, mint, undefined, msg.message_thread_id);
                    return;
                }
            }
            // Handle other unrecognized or unsupported commands silently
            if (msg.text?.startsWith('/buy') || msg.text?.startsWith('/sell') || msg.text === '/wallet' || msg.text === '/withdraw') {
                // These commands are not available in this version
                return;
            }
            if (msg.text === '/bind' || msg.text?.startsWith('/bind ')) {
                const parts = msg.text.split(' ');
                if (parts.length < 2) {
                    bot.sendMessage(chatId, "❌ Usage: <code>/bind [market]</code>\nMarkets: <code>crypto, forex, ai</code>", { parse_mode: 'HTML' });
                    return;
                }
                const lane = parts[1].toLowerCase();
                const market = (lane === 'forex') ? 'forex' : (lane === 'crypto' ? 'crypto' : (lane === 'ai' ? 'ai' : null));
                if (!market) {
                    bot.sendMessage(chatId, "❌ Invalid market. Use <code>crypto</code>, <code>forex</code>, or <code>ai</code>.", { parse_mode: 'HTML' });
                    return;
                }
                try {
                    const groupIdStr = chatId.toString().trim();
                    log(`Attempting to bind for group ${groupIdStr}, market: ${market}`, "telegram");
                    // Check if binding exists for this group and market
                    const existing = await db.select().from(groupBindings).where(and(eq(groupBindings.groupId, groupIdStr), eq(groupBindings.market, market))).limit(1);
                    const cooldownKey = `cooldown_${market}`;
                    const cooldownData = { [cooldownKey]: Date.now() + (10 * 60 * 1000) };
                    if (existing.length > 0) {
                        await db.update(groupBindings).set({
                            topicId: msg.message_thread_id?.toString() || null,
                            lane: market,
                            data: JSON.stringify({ ...((typeof existing[0].data === 'string' ? JSON.parse(existing[0].data) : existing[0].data) || {}), ...cooldownData })
                        }).where(eq(groupBindings.id, existing[0].id));
                    }
                    else {
                        await db.insert(groupBindings).values({
                            groupId: groupIdStr,
                            topicId: msg.message_thread_id?.toString() || null,
                            lane: market,
                            market: market,
                            data: JSON.stringify(cooldownData)
                        });
                    }
                    let response = `✅ <b>Group Bound!</b>\nMarket: <code>${market}</code>\nTopic: <code>${msg.message_thread_id || 'Main'}</code>`;
                    if (market !== 'ai') {
                        response += `\n\n⏱ <i>Cooldown active: Scanning for new institutional setups in 10m...</i>`;
                    }
                    bot.sendMessage(chatId, response, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                }
                catch (dbErr) {
                    log(`Bind error: ${dbErr.message}`, "telegram");
                    bot.sendMessage(chatId, "❌ <b>Database error during binding.</b> Please ensure the bot is admin.", { parse_mode: 'HTML' });
                }
                return;
            }
            if (msg.text === '/unbind' || msg.text?.startsWith('/unbind ')) {
                const parts = msg.text.trim().split(/\s+/);
                const market = parts[1]?.toLowerCase();
                try {
                    const groupIdStr = chatId.toString().trim();
                    log(`Attempting to unbind for group ${groupIdStr}, market: ${market || 'ALL'}`, "telegram");
                    if (market === 'crypto' || market === 'forex' || market === 'ai') {
                        const deleted = await db.delete(groupBindings).where(and(or(eq(groupBindings.groupId, groupIdStr), eq(groupBindings.groupId, groupIdStr.replace("-100", "")), eq(groupBindings.groupId, groupIdStr.includes("-100") ? groupIdStr : `-100${groupIdStr}`)), eq(groupBindings.market, market))).returning();
                        log(`Successfully unbound market ${market} for group ${groupIdStr}. Deleted rows: ${deleted.length}`, "telegram");
                    }
                    else {
                        const deleted = await db.delete(groupBindings).where(or(eq(groupBindings.groupId, groupIdStr), eq(groupBindings.groupId, groupIdStr.replace("-100", "")), eq(groupBindings.groupId, groupIdStr.includes("-100") ? groupIdStr : `-100${groupIdStr}`))).returning();
                        log(`Successfully unbound ALL markets for group ${groupIdStr}. Deleted rows: ${deleted.length}`, "telegram");
                    }
                    bot.sendMessage(chatId, `✅ <b>Group Unbound!</b>${market && (market === 'crypto' || market === 'forex' || market === 'ai') ? `\nMarket: <code>${market}</code>` : '\nAll markets unbound.'}`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                }
                catch (dbErr) {
                    log(`Unbind error: ${dbErr.message}`, "telegram");
                    bot.sendMessage(chatId, "❌ <b>Database error during unbinding.</b>", { parse_mode: 'HTML' });
                }
                return;
            }
            if (msg.text?.startsWith('/help') || msg.text?.startsWith('/start') || msg.text === '/menu') {
                const signalInterval = process.env.SIGNAL_UPDATE_INTERVAL_MIN || '15';
                const helpMessage = `🏛️ <b>SMC Trading Bot - Command Guide</b>\n\n` +
                    `<b>Core Commands:</b>\n` +
                    `• /start or /menu - Access the main trading dashboard\n` +
                    `• /bind [market] - Bind group to <code>crypto</code>, <code>forex</code>, or <code>ai</code>\n` +
                    `• /analyze [pair] - Get a deep-dive institutional analysis\n` +
                    `• /setup [pair] - Find a neutral breakout/pullback setup\n` +
                    `• /progress [pair] - Check the status of an active signal\n` +
                    `• /p [pair] - Quick price lookup for crypto or forex\n` +
                    `• /ai [query] - Ask the AI specialist any trading question (internet-enabled search with memory)\n` +
                    `• /unbind [market] - Unbind group from signals\n` +
                    `• /settings - Configure security and trading preferences\n` +
                    `• /history - View your recent trade history\n\n` +
                    `<b>Advanced Features:</b>\n` +
                    `• Institutional signals generated using enhanced confluence (EMA, RSI, MACD, ATR, Fibonacci, VWAP, Ichimoku, Bollinger, Supertrend, etc.)\n` +
                    `• Send/Reply to a <b>Chart Image</b> with <code>/analyze</code> or <code>/setup</code> for visual AI analysis.\n` +
                    `• Paste a <b>Token Contract/Mint</b> (Solana, Ethereum, BNB, etc.) for a quick overview and AI credibility research.\n` +
                    `• Meme-coin signals available via our other bot (60-85% assurance).\n\n` +
                    `<b>Usage & Support:</b>\n` +
                    `• Free users: 3 command uses per day.\n` +
                    `• AI commands require a valid OPENROUTER_API_KEY or OPENAI_API_KEY.\n` +
                    `• Want unlimited access? Upgrade here: https://t.me/onlysubsbot?start=mTVmGRKJjehzHMqZCnxkU\n` +
                    `• Questions? Ask in our support group: https://t.me/CoinHunterAIBot\n\n` +
                    `<i>Note: Signals are posted automatically to bound groups every ${signalInterval}m (default 10m). AI commands are restricted to the AI topic if bound.</i>`;
                if (isPrivate) {
                    // always show full help on /start or /help in private chat (supports payloads)
                    if (msg.text?.startsWith('/help') || msg.text?.startsWith('/start')) {
                        bot.sendMessage(chatId, helpMessage, { parse_mode: 'HTML' });
                    }
                    else {
                        // other private messages show dashboard/menu
                        await sendMainMenu(chatId, userId);
                    }
                }
                else if (msg.text?.startsWith('/help') || msg.text?.startsWith('/start')) {
                    bot.sendMessage(chatId, helpMessage, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                }
                return;
            }
            if (msg.text === '/settings') {
                const keyboard = [
                    [{ text: "🔒 Security & MEV", callback_data: "settings_mev" }],
                    [{ text: "🎯 Auto TP/SL", callback_data: "settings_tpsl" }],
                    [{ text: "🔑 Wallet Export", callback_data: "settings_export" }],
                    [{ text: "🔙 Back to Menu", callback_data: "main_menu" }]
                ];
                bot.sendMessage(chatId, "⚙️ <b>Bot Settings</b>\n\nConfigure your trading preferences below:", {
                    parse_mode: 'HTML',
                    reply_markup: { inline_keyboard: keyboard }
                });
                return;
            }
            if (msg.text === '/history') {
                const trades = await storage.getTrades(userId);
                if (trades.length === 0) {
                    bot.sendMessage(chatId, "📜 <b>Trade History</b>\n\nYou have no trade history.", { parse_mode: 'HTML' });
                    return;
                }
                const msgHistory = `📜 <b>Trade History</b>\n\n` +
                    trades.slice(0, 10).map(t => `${t.status === 'completed' ? '✅' : '❌'} ${t.mint.slice(0, 8)}... - ${t.amountIn} SOL`).join('\n');
                bot.sendMessage(chatId, msgHistory, { parse_mode: 'HTML' });
                return;
            }
            if (msg.photo && (msg.caption?.startsWith('/analyze') || msg.caption?.startsWith('/setup'))) {
                if (!(await checkAiLane()))
                    return;
                if (!(await checkCommandLimit()))
                    return;
                const parts = msg.caption.split(' ');
                const command = parts[0].replace('/', '');
                const pair = parts[1]?.toUpperCase();
                // Handle image analysis
                const photo = msg.photo[msg.photo.length - 1];
                const fileLink = await bot.getFileLink(photo.file_id);
                bot.sendMessage(chatId, `⏳ <b>Analyzing chart image for ${pair || 'detected pair'}...</b>`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                const workerModule = await import("./signals-worker");
                const aiModule = await import("./ai");
                const worker = workerModule.default || workerModule;
                const ai = aiModule.default || aiModule;
                let targetPair = pair;
                if (!targetPair) {
                    const detected = await ai.extractPairFromImage(fileLink);
                    targetPair = detected || undefined;
                }
                if (targetPair) {
                    const norm = normalizePair(targetPair);
                    if (norm)
                        targetPair = norm;
                }
                if (!targetPair) {
                    // If no pair detected, proceed with chart analysis using candles
                    targetPair = "CHART_IMAGE";
                }
                const sym = targetPair.includes('/') ? targetPair.split('/')[0].toUpperCase() : targetPair.toUpperCase();
                const forexSymbols = ['EUR', 'GBP', 'JPY', 'CHF', 'AUD', 'CAD', 'NZD', 'USD', 'XAU', 'XAG'];
                const isForex = forexSymbols.includes(sym) || (targetPair.includes('/') && forexSymbols.includes(targetPair.split('/')[1].toUpperCase()));
                const marketType = isForex ? "forex" : "crypto";
                worker.runScanner(marketType, true, chatId.toString(), msg.message_thread_id?.toString(), targetPair, command, fileLink);
                return;
            }
            // /progress command to display ongoing signal details
            if (msg.text?.startsWith('/progress')) {
                const parts = msg.text.trim().split(/\s+/);
                const pairRaw = parts[1]?.toUpperCase();
                if (!pairRaw) {
                    bot.sendMessage(chatId, "❌ Usage: /progress <pair> e.g. /progress BTC/USDT", { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                    return;
                }
                const normalized = normalizePair(pairRaw);
                if (!normalized) {
                    bot.sendMessage(chatId, "❌ Invalid pair format. Use e.g. BTC/USDT", { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                    return;
                }
                const signals = await storage.getSignals();
                const active = signals.find(s => s.status === 'active' && s.symbol?.toUpperCase() === normalized);
                if (!active) {
                    // Check if completed
                    const completed = signals.filter(s => s.status === 'completed' && s.symbol?.toUpperCase() === normalized).sort((a, b) => (b.lastUpdateAt?.getTime() || 0) - (a.lastUpdateAt?.getTime() || 0))[0];
                    if (completed) {
                        const data = (typeof completed.data === 'string' ? JSON.parse(completed.data) : completed.data) || {};
                        const timeElapsed = Date.now() - (completed.createdAt?.getTime() || Date.now());
                        const timeInMinutes = Math.round(timeElapsed / (1000 * 60));
                        let msg = `📈 <b>Signal Completed: ${completed.symbol.toUpperCase()}</b>\n\n`;
                        msg += `⏱ <b>Time to Completion:</b> ${timeInMinutes} minutes\n`;
                        msg += `<b>Outcome:</b> ${completed.status === 'completed' ? 'TP/SL Hit' : 'Unknown'}\n\n`;
                        msg += `<b>Brief Explanation:</b>\n${completed.reasoning ? completed.reasoning.split('\n')[0] : 'No explanation.'}`;
                        bot.sendMessage(chatId, msg, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                    } else {
                        bot.sendMessage(chatId, `ℹ️ No active or recent signal for <b>${normalized}</b>.`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                    }
                    return;
                }
                const data = (typeof active.data === 'string' ? JSON.parse(active.data) : active.data) || {};
                const entry = parseFloat(active.entryPrice || "0");
                const currentPrice = data.lastMonitoredPrice || entry;
                const change = currentPrice - entry;
                const changePct = entry > 0 ? (change / entry) * 100 : 0;
                const forexSymbols = ['EUR', 'GBP', 'JPY', 'CHF', 'AUD', 'CAD', 'NZD', 'USD', 'XAU', 'XAG'];
                const isForex = forexSymbols.includes(normalized.split('/')[0]) || forexSymbols.includes(normalized.split('/')[1]);
                const changeDisplay = isForex ? `${change.toFixed(4)} pips` : `${changePct.toFixed(2)}%`;
                let progressMsg = `📈 <b>Signal Progress: ${active.symbol.toUpperCase()}</b>\n\n`;
                progressMsg += `<b>Entry:</b> ${active.entryPrice || 'N/A'}\n`;
                progressMsg += `<b>Current Price:</b> ${currentPrice.toFixed(isForex ? 5 : 2)}\n`;
                progressMsg += `<b>Change:</b> ${changeDisplay}\n`;
                progressMsg += `<b>SL:</b> ${active.sl || 'N/A'}\n`;
                progressMsg += `<b>TP1:</b> ${active.tp1 || 'N/A'}`;
                if (active.tp2) progressMsg += `\n<b>TP2:</b> ${active.tp2}`;
                progressMsg += `\n\n<b>Brief Explanation:</b>\n${active.reasoning ? active.reasoning.split('\n')[0] : 'No explanation.'}`;
                bot.sendMessage(chatId, progressMsg, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                return;
            }

            // /pnl command for leaderboard
            if (msg.text?.startsWith('/pnl')) {
                const parts = msg.text.trim().split(/\s+/);
                const period = parts[1]?.toLowerCase() || 'day';
                if (!['day', 'week', 'month'].includes(period)) {
                    bot.sendMessage(chatId, "❌ Usage: /pnl [day|week|month] e.g. /pnl week", { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                    return;
                }
                const pnlRecords = await storage.getPnlRecords(period);
                if (pnlRecords.length === 0) {
                    bot.sendMessage(chatId, `📊 <b>No PNL records found for this ${period}.</b>`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                    return;
                }
                
                // Group by symbol and calculate totals
                const symbolStats = {};
                pnlRecords.forEach(record => {
                    const symbol = record.symbol;
                    if (!symbolStats[symbol]) {
                        symbolStats[symbol] = { totalPnl: 0, totalPercent: 0, count: 0, wins: 0, losses: 0 };
                    }
                    symbolStats[symbol].totalPnl += parseFloat(record.pnl);
                    symbolStats[symbol].totalPercent += parseFloat(record.pnlPercent);
                    symbolStats[symbol].count += 1;
                    if (parseFloat(record.pnl) > 0) {
                        symbolStats[symbol].wins += 1;
                    } else {
                        symbolStats[symbol].losses += 1;
                    }
                });
                
                // Sort by total PNL
                const sortedSymbols = Object.entries(symbolStats)
                    .sort(([,a], [,b]) => b.totalPnl - a.totalPnl)
                    .slice(0, 10); // Top 10
                
                let pnlMsg = `📊 <b>PNL Leaderboard (${period.toUpperCase()})</b>\n\n`;
                sortedSymbols.forEach(([symbol, stats], index) => {
                    const winRate = stats.count > 0 ? ((stats.wins / stats.count) * 100).toFixed(1) : '0.0';
                    const pnlDisplay = stats.totalPnl >= 0 ? `+$${stats.totalPnl.toFixed(2)}` : `-$${Math.abs(stats.totalPnl).toFixed(2)}`;
                    const percentDisplay = stats.totalPercent >= 0 ? `+${stats.totalPercent.toFixed(2)}%` : `${stats.totalPercent.toFixed(2)}%`;
                    pnlMsg += `${index + 1}. <b>${symbol}</b>\n`;
                    pnlMsg += `   💰 ${pnlDisplay} (${percentDisplay})\n`;
                    pnlMsg += `   📈 ${stats.wins}W/${stats.losses}L (${winRate}%)\n\n`;
                });
                
                bot.sendMessage(chatId, pnlMsg, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                return;
            }

            // Support video uploads for /analyze and /setup (uses media URL)
            if (msg.video && (msg.caption?.startsWith('/analyze') || msg.caption?.startsWith('/setup'))) {
                if (!(await checkAiLane()))
                    return;
                if (!(await checkCommandLimit()))
                    return;
                const parts = msg.caption.split(' ');
                const command = parts[0].replace('/', '');
                const pair = parts[1]?.toUpperCase();
                const fileLink = await bot.getFileLink(msg.video.file_id);
                bot.sendMessage(chatId, `⏳ <b>Analyzing chart video for ${pair || 'detected pair'}...</b>`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                const workerModule = await import("./signals-worker");
                const aiModule = await import("./ai");
                const worker = workerModule.default || workerModule;
                const ai = aiModule.default || aiModule;
                let targetPair = pair;
                if (!targetPair) {
                    const detected = await ai.extractPairFromMedia(fileLink, true);
                    targetPair = detected || undefined;
                }
                if (targetPair) {
                    const norm = normalizePair(targetPair);
                    if (norm)
                        targetPair = norm;
                }
                if (!targetPair) {
                    // If no pair detected, proceed with chart analysis using candles
                    targetPair = "CHART_IMAGE";
                }
                const sym = targetPair.includes('/') ? targetPair.split('/')[0].toUpperCase() : targetPair.toUpperCase();
                const forexSymbols = ['EUR', 'GBP', 'JPY', 'CHF', 'AUD', 'CAD', 'NZD', 'USD', 'XAU', 'XAG'];
                const isForex = forexSymbols.includes(sym) || (targetPair.includes('/') && forexSymbols.includes(targetPair.split('/')[1].toUpperCase()));
                const marketType = isForex ? "forex" : "crypto";
                worker.runScanner(marketType, true, chatId.toString(), msg.message_thread_id?.toString(), targetPair, command, fileLink);
                return;
            }
            if (msg.text?.startsWith('/analyze') || msg.text?.startsWith('/setup')) {
                if (!(await checkAiLane()))
                    return;
                if (!(await checkCommandLimit()))
                    return;
                const parts = msg.text.split(' ');
                const command = parts[0].replace('/', '');
                const pair = parts[1]?.toUpperCase();
                if (!pair) {
                    bot.sendMessage(chatId, `❌ Please provide a pair, e.g. <code>/${command} BTC/USDT</code>`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                    return;
                }
                const feedbackMsg = command === 'setup'
                    ? `⏳ <b>Hang on while we generate a NEUTRAL setup for you...</b>`
                    : `⏳ <b>Hang on while we perform a NEUTRAL analysis for you...</b>`;
                bot.sendMessage(chatId, feedbackMsg, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
                const workerModule = await import("./signals-worker");
                const worker = workerModule.default || workerModule;
                // Robust market type detection
                const forexSymbols = ['EUR', 'GBP', 'JPY', 'CHF', 'AUD', 'CAD', 'NZD', 'USD', 'XAU', 'XAG'];
                const symPrefix = pair.slice(0, 3);
                const isForex = forexSymbols.includes(symPrefix) || (pair.includes('/') && (forexSymbols.includes(pair.split('/')[0]) || forexSymbols.includes(pair.split('/')[1])));
                const marketType = isForex ? "forex" : "crypto";
                // Ensure pair has a slash for scanner consistency if it doesn't already
                let normalizedPair = pair;
                if (!pair.includes('/') && pair.length >= 6) {
                    normalizedPair = `${pair.slice(0, pair.length - 4)}/${pair.slice(pair.length - 4)}`;
                }
                log(`Manual command: ${command} for ${normalizedPair} (${marketType})`, "telegram");
                worker.runScanner(marketType, true, chatId.toString(), msg.message_thread_id?.toString(), normalizedPair, command);
                return;
            }
            if (msg.reply_to_message && msg.text) {
                const replyText = msg.reply_to_message.text || "";
                if (replyText.includes("Please paste the token's Solana contract address (Mint)")) {
                    const mint = msg.text.trim();
                    try {
                        new PublicKey(mint);
                        await sendTokenOverview(chatId, mint);
                    }
                    catch (e) {
                        bot.sendMessage(chatId, "❌ <b>Invalid Solana address.</b> Please try again.", { parse_mode: 'HTML' });
                    }
                }
                else if (replyText.includes("Please enter the token's contract address")) {
                    await sendTokenOverview(chatId, msg.text.trim());
                }
                else if (replyText.includes("Please reply to this message with the Solana destination address")) {
                    const address = msg.text.trim();
                    try {
                        new PublicKey(address);
                        bot.sendMessage(chatId, `💰 <b>Withdrawal</b>\nAddress: <code>${address}</code>\n\nPlease reply to this message with the amount of SOL to withdraw:`, {
                            parse_mode: 'HTML',
                            reply_markup: { force_reply: true }
                        });
                    }
                    catch (e) {
                        bot.sendMessage(chatId, "❌ <b>Invalid Solana Address.</b> Please try again.", { parse_mode: 'HTML' });
                    }
                }
                else if (replyText.includes("Please reply to this message with the amount of SOL to withdraw")) {
                    const amount = parseFloat(msg.text);
                    const addressMatch = replyText.match(/Address: <code>(.*?)<\/code>/);
                    if (!isNaN(amount) && addressMatch) {
                        const address = addressMatch[1];
                        try {
                            const activeWallet = await storage.getActiveWallet(userId);
                            if (!activeWallet)
                                throw new Error("No active wallet.");
                            const connection = new Connection(rpcUrl, "confirmed");
                            const balance = await connection.getBalance(new PublicKey(activeWallet.publicKey));
                            const lamports = Math.floor(amount * 1e9);
                            if (balance < lamports + 5000)
                                throw new Error("Insufficient balance for withdrawal + fees.");
                            const transaction = new Transaction().add(SystemProgram.transfer({
                                fromPubkey: new PublicKey(activeWallet.publicKey),
                                toPubkey: new PublicKey(address),
                                lamports: lamports,
                            }));
                            const keypair = Keypair.fromSecretKey(bs58.decode(activeWallet.privateKey));
                            const signature = await connection.sendTransaction(transaction, [keypair]);
                            await connection.confirmTransaction(signature);
                            // Update balance immediately after withdrawal
                            const newBal = await connection.getBalance(new PublicKey(activeWallet.publicKey));
                            await storage.updateWalletBalance(activeWallet.id, (newBal / 1e9).toFixed(3));
                            bot.sendMessage(chatId, `✅ <b>Withdrawal Successful!</b>\n\nTX: <a href="https://solscan.io/tx/${signature}">${signature.slice(0, 8)}...</a>`, { parse_mode: 'HTML' });
                        }
                        catch (e) {
                            bot.sendMessage(chatId, `❌ <b>Withdrawal Failed:</b> ${e.message}`, { parse_mode: 'HTML' });
                        }
                    }
                }
            }
        }
        catch (e) {
            log(`Message error: ${e.message}`, "telegram");
        }
    });
    bot.on('callback_query', async (query) => {
        const chatId = query.message?.chat.id;
        const userId = query.from.id.toString();
        const data = query.data;
        if (!chatId || !data)
            return;
        try {
            if (data === "main_menu") {
                await sendMainMenu(chatId, userId, query.message?.message_id);
            }
            else if (data === "main_menu_refresh") {
                await sendMainMenu(chatId, userId, query.message?.message_id);
                bot.answerCallbackQuery(query.id, { text: "Refreshed!" });
            }
            else if (data === "under_construction") {
                bot.answerCallbackQuery(query.id, { text: "🚧 Under Construction" });
                bot.sendMessage(chatId, "🚧 <b>Under Construction</b>\n\nThis feature is currently under development. Please check back later.", { parse_mode: 'HTML' });
            }
            else if (data === "menu_settings") {
                const keyboard = [
                    [{ text: "🔒 Security & MEV", callback_data: "settings_mev" }],
                    [{ text: "🎯 Auto TP/SL", callback_data: "settings_tpsl" }],
                    [{ text: "🔑 Wallet Export", callback_data: "settings_export" }],
                    [{ text: "🔙 Back to Menu", callback_data: "main_menu" }]
                ];
                try {
                    await bot.editMessageText("⚙️ <b>Bot Settings</b>\n\nConfigure your trading preferences below:", {
                        chat_id: chatId,
                        message_id: query.message?.message_id,
                        parse_mode: 'HTML',
                        reply_markup: { inline_keyboard: keyboard }
                    });
                }
                catch (e) {
                    if (!e.message.includes("message is not modified"))
                        throw e;
                }
            }
            else if (data === "menu_history") {
                const trades = await storage.getTrades(userId);
                if (trades.length === 0) {
                    bot.sendMessage(chatId, "📜 <b>Trade History</b>\n\nYou have no trade history.", { parse_mode: 'HTML' });
                }
                else {
                    const msgHistory = `📜 <b>Trade History</b>\n\n` +
                        trades.slice(0, 10).map(t => `${t.status === 'completed' ? '✅' : '❌'} ${t.mint.slice(0, 8)}... - ${t.amountIn} SOL`).join('\n');
                    bot.sendMessage(chatId, msgHistory, { parse_mode: 'HTML' });
                }
                bot.answerCallbackQuery(query.id);
            }
            else if (data.startsWith('refresh_overview_')) {
                const mint = data.replace('refresh_overview_', '');
                await sendTokenOverview(chatId, mint, query.message?.message_id);
                bot.answerCallbackQuery(query.id, { text: "Refreshed!" });
            }
            else if (data.startsWith('ai_analyze_')) {
                const mint = data.replace('ai_analyze_', '');
                await executeAiReasoning(chatId, mint);
                bot.answerCallbackQuery(query.id);
            }
            else if (data === "menu_withdraw") {
                bot.sendMessage(chatId, "💰 <b>Withdraw SOL</b>\n\nPlease reply to this message with the Solana destination address:", {
                    parse_mode: 'HTML',
                    reply_markup: { force_reply: true }
                });
                bot.answerCallbackQuery(query.id);
            }
        }
        catch (e) {
            log(`Callback error: ${e.message}`, "telegram");
        }
    });
    log("Telegram bot setup complete.", "telegram");
}
//# sourceMappingURL=telegram.js.map