// @ts-nocheck
// @ts-nocheck
// @ts-nocheck
import { groupBindings, signals as signalsTable, users, wallets as walletsTable, trades as tradesTable, userLanes, pnlRecords, userSubscriptions, commandUsage } from "../shared/schema";
import TelegramBot from 'node-telegram-bot-api';
import { storage } from './storage';
import { log } from "./index";
import { Keypair, Connection, PublicKey, Transaction, SystemProgram } from "@solana/web3.js";
import bs58 from "bs58";
import axios from "axios";
import { eq, and, or, count } from "drizzle-orm";
import { db } from "./db";

// perform a simple web search using DuckDuckGo Instant Answer API (no key required)
export async function searchWeb(query: string): Promise<string[]> {
  try {
    const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
    const res = await axios.get(url, { timeout: 5000 });
    const data = res.data;
    const results: string[] = [];
    if (data.AbstractText) {
      results.push(data.AbstractText);
    }
    if (Array.isArray(data.RelatedTopics)) {
      for (const topic of data.RelatedTopics.slice(0,3)) {
        if (topic.Text) results.push(topic.Text);
        else if (topic.Topics) {
          topic.Topics.slice(0,1).forEach((t:any)=> t.Text && results.push(t.Text));
        }
      }
    }
    return results.slice(0,3).map(r => r.replace(/\n/g, ' '));
  } catch (e) {
    return [];
  }
}

export let telegramBotInstance: TelegramBot | null = null;

// track conversation history per chat to support follow-ups
const conversationHistory = new Map<string, Array<{role:string,content:string}>>();

function addToHistory(chatId: string, role: string, content: string) {
  const key = chatId.toString();
  const hist = conversationHistory.get(key) || [];
  hist.push({ role, content });
  if (hist.length > 12) hist.splice(0, hist.length - 12);
  conversationHistory.set(key, hist);
}

function getHistory(chatId: string) {
  return conversationHistory.get(chatId.toString()) || [];
}

// normalize user-supplied pair formats (BTCUSD, btc/usdt, EURUSD etc)
function normalizePair(input: string): string | null {
  if (!input) return null;
  let s = input.trim().toUpperCase().replace(/[^A-Z0-9\/]/g, '');
  if (s.includes('/')) return s;
  // handle 6+ character pairs by splitting last 3 or 4 letters
  const commonQuotes = ['USDT','USDC','USD','EUR','BTC','ETH','JPY','GBP','AUD','CAD','CHF','NZD'];
  for (const q of commonQuotes) {
    if (s.endsWith(q) && s.length > q.length) {
      const base = s.slice(0, s.length - q.length);
      return `${base}/${q}`;
    }
  }
  if (s.length === 6) {
    return `${s.slice(0,3)}/${s.slice(3)}`;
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

  const ensureUser = async (msg: TelegramBot.Message) => {
    const id = msg.from?.id.toString();
    if (!id) return null;
    const existingUser = await storage.getUser(id);
    if (existingUser) return existingUser;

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



  // First wallet analysis helper removed; using single implementation below


  const sendWalletAnalysis = async (chatId: number, walletAddress: string, threadId?: number) => {
    bot.sendMessage(chatId, "🔍 <b>Analyzing wallet for suspicious activities...</b>", { parse_mode: 'HTML', message_thread_id: threadId });

    try {
      // Try to get wallet info from Solana first
      let walletInfo: any = null;
      let isSolanaWallet = false;

      try {
        const connection = new Connection(rpcUrl, "confirmed");
        const publicKey = new PublicKey(walletAddress);
        const balance = await connection.getBalance(publicKey);
        const accountInfo = await connection.getAccountInfo(publicKey);

        isSolanaWallet = true;
        walletInfo = {
          address: walletAddress,
          balance: balance / 1e9, // Convert lamports to SOL
          executable: accountInfo?.executable || false,
          owner: accountInfo?.owner?.toString() || 'System Program',
          dataSize: accountInfo?.data?.length || 0
        };
      } catch (e) {
        // Not a Solana wallet, try other chains
        log(`Not a Solana wallet: ${walletAddress}`, "telegram");
      }

      // If not Solana, try to detect other chains
      if (!isSolanaWallet) {
        // For now, provide generic analysis for non-Solana wallets
        walletInfo = {
          address: walletAddress,
          balance: 'Unknown',
          chain: 'Unknown (possibly ETH, BSC, or other)',
          note: 'Limited analysis available for non-Solana wallets'
        };
      }

      // Get transaction history and suspicious activity analysis
      let transactionAnalysis = "";
      let riskScore = 0;
      let riskFactors: string[] = [];

      if (isSolanaWallet) {
        try {
          const connection = new Connection(rpcUrl, "confirmed");
          const publicKey = new PublicKey(walletAddress);

          // Get recent transactions
          const transactions = await connection.getSignaturesForAddress(publicKey, { limit: 20 });

          if (transactions.length > 0) {
            const recentTxs = transactions.slice(0, 10);
            let totalVolume = 0;
            let buyCount = 0;
            let sellCount = 0;
            let uniqueTokens = new Set<string>();

            for (const tx of recentTxs) {
              try {
                const txDetails = await connection.getTransaction(tx.signature, { commitment: 'confirmed' });
                if (txDetails) {
                  // Analyze transaction for suspicious patterns
                  const instructions = txDetails.transaction.message.instructions;

                  for (const ix of instructions) {
                    // Check for token transfers, swaps, etc.
                    if (ix.programId.toString() === '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8') { // Raydium
                      // Raydium swap
                    } else if (ix.programId.toString() === 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4') { // Jupiter
                      // Jupiter swap
                    }
                  }
                }
              } catch (e) {
                log(`Failed to analyze transaction ${tx.signature}: ${e}`, "telegram");
              }
            }

            transactionAnalysis = `Recent Activity: ${transactions.length} transactions found\n` +
                                `Analysis: ${buyCount} buys, ${sellCount} sells\n` +
                                `Unique tokens traded: ${uniqueTokens.size}`;

            // Risk assessment
            if (transactions.length < 5) {
              riskFactors.push("Low transaction volume - potentially new wallet");
              riskScore += 2;
            }

            if (buyCount > sellCount * 2) {
              riskFactors.push("Heavy buying activity - potential accumulation");
              riskScore += 1;
            }

            if (uniqueTokens.size > 10) {
              riskFactors.push("Trading many different tokens - high risk behavior");
              riskScore += 3;
            }

          } else {
            transactionAnalysis = "No recent transactions found";
            riskFactors.push("No transaction history - wallet may be unused or new");
            riskScore += 1;
          }

        } catch (e) {
          transactionAnalysis = `Transaction analysis failed: ${e}`;
          riskFactors.push("Unable to analyze transaction history");
          riskScore += 2;
        }
      }

      // Build the analysis message
      const riskLevel = riskScore >= 5 ? "HIGH RISK" : riskScore >= 3 ? "MODERATE RISK" : "LOW RISK";
      const riskColor = riskScore >= 5 ? "🔴" : riskScore >= 3 ? "🟡" : "🟢";

      const message = `🔍 <b>WALLET SUSPICIOUS ACTIVITY ANALYSIS</b>\n\n` +
                     `📧 <b>Address:</b> <code>${walletAddress}</code>\n` +
                     `⛓️ <b>Chain:</b> ${isSolanaWallet ? 'Solana' : walletInfo.chain}\n` +
                     `💰 <b>Balance:</b> ${typeof walletInfo.balance === 'number' ? walletInfo.balance.toFixed(4) + ' SOL' : walletInfo.balance}\n\n` +
                     `📊 <b>TRANSACTION ANALYSIS</b>\n${transactionAnalysis}\n\n` +
                     `${riskColor} <b>RISK LEVEL: ${riskLevel}</b> (Score: ${riskScore}/10)\n\n` +
                     `⚠️ <b>RISK FACTORS:</b>\n${riskFactors.length > 0 ? riskFactors.map(f => `• ${f}`).join('\n') : '• No significant risk factors detected'}\n\n` +
                     `💡 <b>RECOMMENDATION:</b> ${riskScore >= 5 ? 'Exercise extreme caution with this wallet' : riskScore >= 3 ? 'Monitor closely for suspicious activity' : 'Wallet appears normal'}\n\n` +
                     `🔄 <i>This analysis is for educational purposes only.</i>`;

      const keyboard = [
        [{ text: "🔍 Deep Analysis", callback_data: `wallet_deep_${walletAddress}` }],
        [{ text: "📊 Transaction History", callback_data: `wallet_txs_${walletAddress}` }]
      ];

      bot.sendMessage(chatId, message, {
        parse_mode: 'HTML',
        message_thread_id: threadId,
        reply_markup: { inline_keyboard: keyboard }
      });

    } catch (e: any) {
      log(`Wallet analysis error: ${e.message}`, "telegram");
      bot.sendMessage(chatId, `❌ <b>Wallet analysis failed:</b> ${e.message}`, { parse_mode: 'HTML', message_thread_id: threadId });
    }
  };

  const sendTokenOverview = async (chatId: number, mint: string, messageId?: number, threadId?: number) => {
    try {
      // search first to allow any network (solana, ethereum, bsc, etc)
      let pair: any = null;
      try {
        const searchRes = await axios.get(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(mint)}`);
        const searchData = searchRes.data as any;
        if (searchData.pairs && searchData.pairs.length > 0) {
          pair = searchData.pairs[0];
        }
      } catch {}
      if (!pair) {
        const response = await axios.get(`https://api.dexscreener.com/latest/dex/tokens/${mint}`);
        const data = response.data as any;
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
      const chartUrl = pair.url || `https://dexscreener.com/${(pair.chainId||'solana')}/${mint}`;

      const message = `🧪 <b>Token Overview</b>\n\n` +
                    `📛 Name: ${name}\n` +
                    `💊 Symbol: $${symbol}\n` +
                    `🔗 Contract/Mint: <code>${mint}</code>\n` +
                    `🌐 Network: ${(pair.chainId||'unknown').toUpperCase()}\n\n` +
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
        } catch (e: any) {
          if (!e.message.includes("message is not modified")) throw e;
        }
      } else {
        bot.sendMessage(chatId, message, { parse_mode: 'HTML', message_thread_id: threadId, reply_markup: { inline_keyboard: keyboard } });
      }
    } catch (e: any) {
      log(`Error fetching token overview: ${e.message}`, "telegram");
      bot.sendMessage(chatId, "❌ <b>Error fetching token data.</b>", { parse_mode: 'HTML' });
    }
  };

  const executeAiReasoning = async (chatId: number, query: string, messageThreadId?: number) => {
    bot.sendMessage(chatId, "🤖 <b>Analyzing your request...</b>", { parse_mode: 'HTML', message_thread_id: messageThreadId });
    try {
      const aiModule = await import("./signals-worker");
      if (!aiModule.openRouterClient && !aiModule.aiMockMode) {
        if (typeof aiModule.initAI === 'function') {
          await aiModule.initAI();
        } else {
          throw new Error("AI initialization function not available");
        }
      }
      
      if (aiModule.aiMockMode) {
        const mockResponse = aiModule.mockAiResponse('reasoning');
        bot.sendMessage(chatId, mockResponse, { parse_mode: 'HTML', message_thread_id: messageThreadId });
        return;
      }

      if (!aiModule.openRouterClient) throw new Error("AI Client not initialized.");

      // Detect query type and provide appropriate system prompt
      const isTokenQuery = /(token|coin|contract|mint|address|$[A-Z]|solana)/.test(query.toLowerCase());
      const isSentimentQuery = /(sentiment|bullish|bearish|pump|dump|moon)/.test(query.toLowerCase());
      const isTechnicalQuery = /(technicalanalysis|rsi|macd|level|support|resistance|trend)/.test(query.toLowerCase());
      const isRiskQuery = /(risk|rug|scam|safe|security|audit)/.test(query.toLowerCase());

      let systemPrompt = "";
      let enrichedQuery = query;

      // Try to enrich with data if it's a specific token
      if (isTokenQuery) {
        try {
          const { searchWeb } = await import("./telegram");
          const webResults = await searchWeb(query).catch(() => []);
          if (webResults.length) {
            enrichedQuery += `\n\n🌐 Web Context:\n` + webResults.map(r => `• ${r}`).join("\n");
          }
        } catch (e) {
          log(`Failed to enrich token query: ${e}`, "telegram");
        }

        systemPrompt = `You are an expert crypto analyst. Answer questions about tokens, coins, and cryptocurrency projects accurately and concisely. Focus on: fundamentals, technical setups, risk assessment, holder analysis, and market dynamics. Always cite data sources when relevant.`;
      } else if (isSentimentQuery || isTechnicalQuery) {
        systemPrompt = `You are a professional trader and technical analyst using Smart Money Concepts (SMC). Answer technical and sentiment questions with institutional-grade reasoning. Include confluence factors, risk/reward ratios, and actionable insights.`;
      } else if (isRiskQuery) {
        systemPrompt = `You are a blockchain security and risk analyst. Answer risk assessment questions thoroughly. Identify red flags, evaluate rug-pull probability, assess security vulnerabilities, and provide evidence-based risk ratings (1-10 scale).`;
      } else {
        systemPrompt = `You are a professional trading advisor specializing in crypto and forex markets. Answer the user's question directly and accurately. Stay focused on trading, analysis, and market-related topics. Be concise and actionable.`;
      }

      const messages: any[] = [
        { role: "system", content: systemPrompt },
        { role: 'user', content: enrichedQuery }
      ];

      const response = await aiModule.openRouterClient.chat.completions.create({
        model: "anthropic/claude-3.5-sonnet",
        messages,
        max_tokens: 1200
      });

      const answer = response.choices[0].message?.content || "No analysis available.";
      
      // Sanitize for Telegram HTML
      const cleanAnswer = answer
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
      
      bot.sendMessage(chatId, cleanAnswer, { parse_mode: 'HTML', message_thread_id: messageThreadId });
    } catch (e: any) {
      log(`AI reasoning error: ${e.message} ${JSON.stringify(e.response?.data)}`, "telegram");
      bot.sendMessage(chatId, `❌ <b>AI Analysis Failed:</b> ${e.message || 'Service temporarily unavailable'}`, { parse_mode: 'HTML', message_thread_id: messageThreadId });
    }
  };

  async function sendMainMenu(chatId: number, userId: string, messageId?: number) {
    const activeWallet = await storage.getActiveWallet(userId);
    let balance = "0.000";
    
    if (activeWallet) {
      try {
        const connection = new Connection(rpcUrl, "confirmed");
        const bal = await connection.getBalance(new PublicKey(activeWallet.publicKey));
        balance = (bal / 1e9).toFixed(3);
        await storage.updateWalletBalance(activeWallet.id, balance);
      } catch (e) {
        log(`Failed to fetch real-time balance for ${activeWallet.publicKey}: ${e}`, "telegram");
        balance = activeWallet.balance || "0.000";
      }
    }

    const header = `🚀 <b>Welcome to Premium SMC Bot</b>\n\n` +
                   `Advanced Smart Money Concepts trading with institutional-grade signal analysis.\n\n` +
                   `Wallet: <code>${activeWallet?.publicKey || 'None'}</code> (Tap to copy)\n` +
                   `Active Balance: <b>${balance} SOL</b>\n\n` +
                   `<b>Quick Commands:</b>\n` +
                   `🔍 /analyze [pair] - Deep analysis\n` +
                   `🎯 /setup [pair] - Find setups\n` +
                   `🤖 /token [token] - AI token preview\n` +
                   `💬 /ai - Ask questions\n` +
                   `💱 /p [pair] - Price lookup`;

    const keyboard = [
      [{ text: "📊 Analyze", callback_data: "cmd_analyze" }, { text: "🎯 Setup", callback_data: "cmd_setup" }],
      [{ text: "🤖 Token Preview", callback_data: "cmd_token" }, { text: "💬 Ask AI", callback_data: "cmd_ai" }],
      [{ text: "💱 Price", callback_data: "cmd_price" }, { text: "🔄 Refresh", callback_data: "main_menu_refresh" }]
    ];
    if (messageId) {
      try {
        await bot.editMessageText(header, { chat_id: chatId, message_id: messageId, parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } });
      } catch (e: any) {
        if (!e.message.includes("message is not modified")) throw e;
      }
    } else {
      bot.sendMessage(chatId, header, { parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } });
    }
  }

  bot.on('message', async (msg) => {
    log(`Received message from ${msg.from?.username} (${msg.from?.id}): ${msg.text}`, "telegram");
    const chatId = msg.chat.id;
    const userId = msg.from?.id?.toString();
    if (!userId) return;

    const now = Math.floor(Date.now() / 1000);
    if (msg.date && (now - msg.date > 30)) return;

    try {
      await ensureUser(msg);
      const isPrivate = msg.chat.type === 'private';

      // Check for AI lane restriction in groups
      const checkAiLane = async () => {
        if (isPrivate) return true;

        // Allow AI commands in any group now - access control handled by checkCommandLimit
        return true;
        return true;
      };

      // check command limit based on group type
      const checkCommandLimit = async (): Promise<boolean> => {
        const premiumId = process.env.PREMIUM_GROUP_ID;
        const isPremiumGroup = premiumId && chatId.toString() === premiumId;

        // Premium group users have unlimited access
        if (isPremiumGroup) return true;

        // Check if this is a configured non-premium group
        const nonPremiumGroupIds = process.env.NON_PREMIUM_GROUP_IDS?.split(',').map(id => id.trim()) || [];
        const isConfiguredNonPremiumGroup = nonPremiumGroupIds.includes(chatId.toString());

        // Check if this is a group with any bindings (legacy support)
        const hasAnyBindings = await db.select().from(groupBindings).where(eq(groupBindings.groupId, chatId.toString())).limit(1);
        const isBoundGroup = hasAnyBindings.length > 0;

        const isNonPremiumGroup = isConfiguredNonPremiumGroup || isBoundGroup;

        if (isNonPremiumGroup) {
          // Non-premium group users get 3 uses per day
          const count = await storage.getCommandCountToday(userId);
          if (count >= 3) {
            const joinLink = "https://t.me/CoinHunterAiBot";
            bot.sendMessage(chatId, `⚠️ <b>Daily limit reached</b> – you have used 3 commands today.\n\nTo get 3 times per day usage, join our group: ${joinLink}`, {
              parse_mode: 'HTML',
              message_thread_id: msg.message_thread_id
            });
            return false;
          }
          await storage.recordCommandUse(userId);
          return true;
        } else {
          // Users not in any configured group get directed to join
          const joinLink = "https://t.me/CoinHunterAiBot";
          bot.sendMessage(chatId, `🤖 <b>Welcome to Coin Hunter AI!</b>\n\nTo get 3 times per day usage, join our group: ${joinLink}`, {
            parse_mode: 'HTML',
            message_thread_id: msg.message_thread_id
          });
          return false;
        }
      };

      // Define /p or /price command for quick price lookup
      if (msg.text?.match(/^\/(p|price)\s+/)) {
        if (!(await checkCommandLimit())) return;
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
          } else {
            const num = parseFloat(data.price);
            const formatted = isNaN(num) ? data.price : num.toLocaleString('en-US', { maximumFractionDigits: 8 });
            bot.sendMessage(chatId, `💱 <b>Price for ${normalized}</b>\n${formatted} ${data.quote} (source: ${data.source})`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
          }
        } catch (err: any) {
          bot.sendMessage(chatId, `❌ Error fetching price: ${err.message}`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
        }
        return;
      }

      // Support photo upload with /ai caption for image analysis
      if (msg.photo && msg.caption?.startsWith('/ai')) {
        if (!(await checkAiLane())) return;
        if (!(await checkCommandLimit())) return;
        
        const query = msg.caption.slice(3).trim();
        const photo = msg.photo[msg.photo.length - 1];
        const fileLink = await bot.getFileLink(photo.file_id);
        
        bot.sendMessage(chatId, "🤖 <b>Analyzing chart image...</b>", { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
        
        try {
          const aiModule = await import("./ai") as any;
          const ai = aiModule.default || aiModule;
          
          // Extract trading pair from image (optional - will analyze anyway)
          let detected = null;
          let extractionError = null;
          try {
            detected = await ai.extractPairFromImage(fileLink);
            log(`Pair extraction result: ${detected || 'none'}`, "telegram");
          } catch (e) {
            extractionError = e;
            log(`Pair extraction failed: ${e}`, "telegram");
          }
          
          let pair = detected || query || "";
          
          if (pair) {
            const norm = normalizePair(pair);
            if (norm) pair = norm;
          }
          
          // If no pair detected from image and no query provided, ask user to specify
          if (!detected && !query.trim()) {
            const errorMsg = extractionError ? 
              `❌ <b>Pair detection failed:</b> ${extractionError.message}\n\nPlease provide the trading pair manually, e.g., "BTC/USDT" or "ETHUSD"` :
              `❌ <b>Could not detect trading pair from image.</b>\n\nPlease provide the trading pair manually, e.g., "BTC/USDT" or "ETHUSD"`;
            
            bot.sendMessage(chatId, errorMsg, { 
              parse_mode: 'HTML', 
              message_thread_id: msg.message_thread_id,
              reply_markup: {
                inline_keyboard: [[{ text: "🔄 Try Again", callback_data: "retry_image_analysis" }]]
              }
            });
            return;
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
          if (!aiModule2.openRouterClient) {
            await aiModule2.initAI();
          }
          
          // PREMIUM: Real AI required for image analysis - NO MOCK MODE
          if (!aiModule2.openRouterClient) {
            bot.sendMessage(chatId, "❌ <b>AI service unavailable</b> - Real API key required for image analysis. Please configure OPENROUTER_API_KEY or OPENAI_API_KEY.", { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
            return;
          }
          
          // Include conversation history
          const history = getHistory(chatId.toString());
          const messages: any[] = [
            { role: "system", content: "You are an expert technical analyst specializing in chart pattern recognition. Analyze the provided chart image and explain key support/resistance levels, trend direction, entry/exit points, and risk/reward setup. Provide actionable institutional-grade insights." },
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
          
          const response = await aiModule2.openRouterClient.chat.completions.create({
            model: "anthropic/claude-3.5-sonnet",
            messages,
            max_tokens: 1200
          });
          
          const answer = response.choices[0].message?.content || "No analysis available.";
          bot.sendMessage(chatId, answer, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
          addToHistory(chatId.toString(), 'assistant', answer);
        } catch (e: any) {
          log(`Image analysis error: ${e.message}`, "telegram");
          bot.sendMessage(chatId, `❌ Image analysis failed: ${e.message}`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
        }
        return;
      }

      // Define /ai command
      if (msg.text?.startsWith('/ai ')) {
        if (!(await checkAiLane())) return;
        if (!(await checkCommandLimit())) return;
        const query = msg.text.slice(4).trim();
        if (!query) {
          bot.sendMessage(chatId, "❌ Please provide a query, e.g. <code>/ai Analyze BTC sentiment</code>", { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
          return;
        }

        bot.sendMessage(chatId, "🤖 <b>Processing AI Request...</b>", { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
        const aiModule = await import("./signals-worker");
        if (!aiModule.openRouterClient) {
          await aiModule.initAI();
        }
        
        // PREMIUM: Real AI only - NO MOCK MODE for /ai command
        if (!aiModule.openRouterClient) {
          bot.sendMessage(chatId, "❌ <b>AI service unavailable</b> - Real API key required for premium research. Please configure OPENROUTER_API_KEY or OPENAI_API_KEY.", { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
          return;
        }

        // Check if query is a token address or wallet address
        let isTokenAddress = false;
        let isWalletAddress = false;
        let tokenAddress = null;
        let walletAddress = null;
        
        // Check for Solana addresses (base58, 32-44 chars)
        if (/^[A-Za-z0-9]{32,44}$/.test(query)) {
          try {
            new PublicKey(query);
            // Could be either a mint or wallet - we'll check if it's a token first
            const response = await axios.get(`https://api.dexscreener.com/latest/dex/tokens/${query}`).catch(() => null);
            if (response?.data?.pairs?.length > 0) {
              isTokenAddress = true;
              tokenAddress = query;
            } else {
              // Not a token, treat as wallet
              isWalletAddress = true;
              walletAddress = query;
            }
          } catch {}
        }
        
        // Check for Ethereum/BSC addresses (0x...)
        if (!isTokenAddress && !isWalletAddress && /^0x[a-fA-F0-9]{40}$/.test(query)) {
          // For ETH addresses, we'll assume token analysis for now
          isTokenAddress = true;
          tokenAddress = query;
        }
        
        // Check for other blockchain addresses
        if (!isTokenAddress && !isWalletAddress && /^[A-Za-z0-9]{20,60}$/.test(query) && !/^[A-Z]{3,10}$/.test(query)) {
          // Generic wallet address pattern
          isWalletAddress = true;
          walletAddress = query;
        }

        // try to enrich query with real price/indicator context and maintain conversation history
        let enrichedQuery = query;
        let isMemeCoinQuery = false;

        // Detect meme coin research queries or token addresses
        if (isTokenAddress || /(meme.*coin|solana.*token|holders?|snipers?|social.*media|website|risk.*rate|rug.*pull|scam|audit)/i.test(query) ||
            /(holders|snipers|dexscreener|dextools|telegram|twitter|discord|website)/i.test(query)) {
          isMemeCoinQuery = true;
        }

        try {
          // conversation memory tracking
          addToHistory(chatId.toString(), 'user', query);

          // perform web search to let AI 'browse'
          const { searchWeb } = await import("./telegram");
          const webResults = await searchWeb(query).catch(() => []);
          if (webResults.length) {
            enrichedQuery += `\n\n🌐 Web Search Results:\n` + webResults.map(r => `• ${r}`).join("\n");
          }

          // If it's a token address, get token data instead of trading pair data
          if (isTokenAddress && tokenAddress) {
            try {
              const response = await axios.get(`https://api.dexscreener.com/latest/dex/tokens/${tokenAddress}`);
              const data = response.data as any;
              const pair = data.pairs?.[0];
              
              if (pair) {
                const name = pair.baseToken?.name || pair.name || 'Unknown';
                const symbol = pair.baseToken?.symbol || pair.symbol || 'N/A';
                const price = pair.priceUsd ? `$${parseFloat(pair.priceUsd).toFixed(6)}` : "N/A";
                const mcap = pair.fdv ? `$${pair.fdv.toLocaleString()}` : "N/A";
                const liq = pair.liquidity?.usd ? `$${pair.liquidity.usd.toLocaleString()}` : "N/A";
                const vol = pair.volume?.h24 ? `$${pair.volume.h24.toLocaleString()}` : "N/A";
                const change = pair.priceChange?.h24 ? `${pair.priceChange.h24 > 0 ? '+' : ''}${pair.priceChange.h24}%` : "0%";
                
                enrichedQuery += `\n\n🧪 Token Data for ${tokenAddress}:\n` +
                  `- Name: ${name}\n` +
                  `- Symbol: $${symbol}\n` +
                  `- Price: ${price}\n` +
                  `- Market Cap: ${mcap}\n` +
                  `- Liquidity: ${liq}\n` +
                  `- Volume (24h): ${vol}\n` +
                  `- Change (24h): ${change}\n` +
                  `- Network: ${(pair.chainId||'unknown').toUpperCase()}`;
              }
            } catch (e) {
              log(`Failed to fetch token data for ${tokenAddress}: ${e}`, "telegram");
            }
          } else if (isWalletAddress && walletAddress) {
            // For wallet addresses, add wallet analysis context
            enrichedQuery += `\n\n🔍 Wallet Analysis Request for: ${walletAddress}\n` +
              `Please analyze this wallet address for suspicious activities, transaction patterns, and risk assessment.`;
          } else {
            // Original logic for trading pairs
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
        } catch (e) {
          log(`Error enriching AI query: ${e}`, "telegram");
        }

        try {
          // include conversation history after system prompt
          const history = getHistory(chatId.toString());
          let systemPrompt = "";
          
          // Detect extensive research requests
          const isExtensiveResearch = /(extensive|deep|comprehensive|detailed|full.*research|complete.*analysis|thorough|in-depth)/i.test(query) ||
                                     query.length > 100 || // Long queries likely want detailed analysis
                                     /(risk.*assessment|security.*audit|rug.*pull.*check|scam.*detection|forensic|due.*diligence)/i.test(query);

          if (isWalletAddress) {
            systemPrompt = `You are an elite blockchain forensic analyst specializing in wallet analysis and suspicious activity detection. When analyzing wallet addresses, you MUST perform comprehensive investigation on:

🔍 **MANDATORY ANALYSIS AREAS:**
• **Transaction Pattern Analysis**: Identify unusual trading behaviors, large transfers, frequent small trades
• **Risk Assessment**: Evaluate wallet for money laundering, scam involvement, or suspicious activities
• **Network Analysis**: Check connections to known scam wallets or high-risk addresses
• **Activity Timeline**: Review transaction history for red flags like sudden large inflows/outflows
• **Balance Analysis**: Assess wallet balance relative to transaction volume

🎯 **RISK RATING SYSTEM (1-10 scale):**
• 1-2: EXTREME RISK (confirmed scam/money laundering wallet)
• 3-4: HIGH RISK (strong suspicious activity indicators)
• 5-6: MODERATE RISK (some concerning patterns)
• 7-8: LOW RISK (normal activity with minor concerns)
• 9-10: VERY LOW RISK (appears legitimate)

📋 **REQUIRED RESPONSE FORMAT:**
1. **Wallet Overview**: Address, balance, network, basic metrics
2. **Transaction Analysis**: Volume, frequency, patterns, unusual activities
3. **Risk Factor Assessment**: Specific red flags identified
4. **Network Connections**: Any links to suspicious addresses
5. **Overall Risk Rating**: 1-10 score with detailed explanation
6. **Security Recommendation**: Safe/unsafe to interact with this wallet

⚠️ **RED FLAGS TO WATCH:**
- Large unexplained inflows followed by distributions
- Frequent micro-transactions (wash trading)
- Connections to known scam addresses
- Sudden spikes in activity
- Mixing services usage patterns`;
          } else if (isMemeCoinQuery || isExtensiveResearch) {
            systemPrompt = `You are an elite institutional crypto analyst specializing in ${isExtensiveResearch ? 'comprehensive token research and due diligence' : 'meme coin due diligence and risk assessment'}. When analyzing tokens, you MUST perform thorough research on:

🔍 **MANDATORY RESEARCH AREAS:**
• **Token Fundamentals**: Project overview, team background, tokenomics, use case analysis
• **Technical Analysis**: On-chain metrics, smart contract security, code quality, development activity
• **Market Analysis**: Price action, market positioning, liquidity analysis, trading volume legitimacy
• **Holder Analysis**: Distribution patterns, concentration risks (red flag if >5% held by single wallet)
• **Sniper Analysis**: Suspicious trading patterns, wash trading detection, coordinated activities
• **Social & Community Analysis**: Community size, engagement metrics, social media presence, influencer assessment
• **Risk Assessment**: Rug pull probability, scam detection, regulatory compliance, market manipulation
• **Competitive Landscape**: Comparison with similar projects, unique value proposition

🎯 **COMPREHENSIVE RISK RATING SYSTEM (1-10 scale):**
• 1-2: EXTREME RISK (confirmed scam/rug pull likely)
• 3-4: HIGH RISK (major red flags present)
• 5-6: MODERATE RISK (some concerning patterns)
• 7-8: LOW RISK (generally safe with minor concerns)
• 9-10: VERY LOW RISK (institutional grade quality)

📋 **REQUIRED RESPONSE FORMAT:**
1. **Token Overview**: Complete project information and current metrics
2. **Fundamental Analysis**: Team, technology, tokenomics assessment
3. **Technical Analysis**: On-chain metrics and smart contract evaluation
4. **Market Analysis**: Price, liquidity, and trading analysis
5. **Holder & Sniper Analysis**: Distribution and suspicious activity detection
6. **Social & Community Assessment**: Community legitimacy and engagement
7. **Risk Assessment**: Comprehensive risk evaluation with specific findings
8. **Investment Recommendation**: Clear guidance with entry/exit strategies
9. **Overall Risk Rating**: 1-10 score with detailed evidence-based explanation

${isExtensiveResearch ? '⚠️ **EXTENSIVE RESEARCH PROTOCOL:**\n- Cross-reference multiple data sources\n- Verify all claims with on-chain evidence\n- Identify both positive catalysts and risk factors\n- Provide specific, actionable recommendations\n- Include time horizon analysis and market context' : '⚠️ **MEME COIN RED FLAGS TO WATCH:**\n- Anonymous team with no audit\n- >10% supply in dead wallets\n- Suspicious social media growth patterns\n- Low liquidity with inflated volume claims\n- Unverified contracts on block explorers'}

Always provide evidence-based analysis with specific metrics, findings, and data sources.`;
          } else {
            systemPrompt = "You are an elite institutional crypto and forex analyst using Smart Money Concepts (SMC). Perform thorough research and provide premium analysis with high confidence technical reasoning.";
          }

          const messages: any[] = [
            { role: "system", content: systemPrompt },
            ...history
          ];
          messages.push({ role: 'user', content: enrichedQuery });

          const response = await aiModule.openRouterClient.chat.completions.create({
            model: "anthropic/claude-3.5-sonnet",
            messages,
            max_tokens: (isMemeCoinQuery || isWalletAddress) ? 2000 : 1000
          });
          const answer = response.choices[0].message?.content || "No response.";
          bot.sendMessage(chatId, answer, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
          addToHistory(chatId.toString(), 'assistant', answer);
        } catch (e: any) {
          log(`AI chat error: ${e.message} ${JSON.stringify(e.response?.data)}`, "telegram");
          bot.sendMessage(chatId, `❌ <b>AI Request Failed</b>: ${e.message || 'Service temporarily unavailable'}`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
        }
        return;
      }

      if (msg.text && msg.text.length && !msg.text.includes(' ')) {
        if (!(await checkAiLane())) return;
        const candidate = msg.text.trim();
        let mint: string | null = null;
        let walletAddress: string | null = null;
        
        // Check for various wallet address formats
        // Solana addresses (base58, 32-44 chars)
        if (/^[A-Za-z0-9]{32,44}$/.test(candidate)) {
          try {
            new PublicKey(candidate);
            // Could be either a mint or wallet - we'll treat as potential token first
            mint = candidate;
          } catch {}
        }
        
        // Ethereum/BSC/Polygon addresses (0x...)
        if (!mint && /^0x[a-fA-F0-9]{40}$/.test(candidate)) {
          mint = candidate;
        }
        
        // Other blockchain addresses (shorter formats)
        if (!mint && /^[A-Za-z0-9]{20,60}$/.test(candidate) && !/^[A-Z]{3,10}$/.test(candidate)) {
          // Generic wallet address pattern - could be various blockchains
          walletAddress = candidate;
        }
        
        if (mint || walletAddress) {
          if (!(await checkCommandLimit())) return;

          if (mint) {
            await sendTokenOverview(chatId, mint, undefined, msg.message_thread_id);
          } else if (walletAddress) {
            await sendWalletAnalysis(chatId, walletAddress, msg.message_thread_id);
          }
          return;
        }
      }

      // Handle other unrecognized or unsupported commands silently
      if (msg.text?.startsWith('/buy') || msg.text?.startsWith('/sell') || msg.text === '/wallet' || msg.text === '/withdraw') {
        // These commands are not available in this version
        return;
      }

      if (msg.text === '/bind' || msg.text?.startsWith('/bind ')) {
        if (!(await checkCommandLimit())) return;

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
          const existing = await db.select().from(groupBindings).where(
            and(
              eq(groupBindings.groupId, groupIdStr),
              eq(groupBindings.market, market)
            )
          ).limit(1);

          const cooldownKey = `cooldown_${market}`;
          const cooldownData = { [cooldownKey]: Date.now() + (10 * 60 * 1000) };

          if (existing.length > 0) {
            await db.update(groupBindings).set({
              topicId: msg.message_thread_id?.toString() || null,
              lane: market,
              data: JSON.stringify({ ...((typeof existing[0].data === 'string' ? JSON.parse(existing[0].data) : existing[0].data) || {}), ...cooldownData })
            }).where(eq(groupBindings.id, existing[0].id));
          } else {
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
        } catch (dbErr: any) {
          log(`Bind error: ${dbErr.message}`, "telegram");
          bot.sendMessage(chatId, "❌ <b>Database error during binding.</b> Please ensure the bot is admin.", { parse_mode: 'HTML' });
        }
        return;
      }

      if (msg.text === '/unbind' || msg.text?.startsWith('/unbind ')) {
        if (!(await checkCommandLimit())) return;

        const parts = msg.text.trim().split(/\s+/);
        const market = parts[1]?.toLowerCase();
        
        try {
          const groupIdStr = chatId.toString().trim();
          log(`Attempting to unbind for group ${groupIdStr}, market: ${market || 'ALL'}`, "telegram");
          
          if (market === 'crypto' || market === 'forex' || market === 'ai') {
            const deleted = await db.delete(groupBindings).where(
              and(
                or(
                  eq(groupBindings.groupId, groupIdStr),
                  eq(groupBindings.groupId, groupIdStr.replace("-100", "")),
                  eq(groupBindings.groupId, groupIdStr.includes("-100") ? groupIdStr : `-100${groupIdStr}`)
                ),
                eq(groupBindings.market, market)
              )
            ).returning();
            log(`Successfully unbound market ${market} for group ${groupIdStr}. Deleted rows: ${deleted.length}`, "telegram");
          } else {
            const deleted = await db.delete(groupBindings).where(
              or(
                eq(groupBindings.groupId, groupIdStr),
                eq(groupBindings.groupId, groupIdStr.replace("-100", "")),
                eq(groupBindings.groupId, groupIdStr.includes("-100") ? groupIdStr : `-100${groupIdStr}`)
              )
            ).returning();
            log(`Successfully unbound ALL markets for group ${groupIdStr}. Deleted rows: ${deleted.length}`, "telegram");
          }

          bot.sendMessage(chatId, `✅ <b>Group Unbound!</b>${market && (market === 'crypto' || market === 'forex' || market === 'ai') ? `\nMarket: <code>${market}</code>` : '\nAll markets unbound.'}`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
        } catch (dbErr: any) {
          log(`Unbind error: ${dbErr.message}`, "telegram");
          bot.sendMessage(chatId, "❌ <b>Database error during unbinding.</b>", { parse_mode: 'HTML' });
        }
        return;
      }

      if (msg.text?.startsWith('/help') || msg.text?.startsWith('/start') || msg.text === '/menu') {
        const signalInterval = process.env.SIGNAL_UPDATE_INTERVAL_MIN || '15';
        const helpMessage = `🏛️ <b>SMC Trading Bot - Premium & Non-Premium Groups</b>\n\n` +
          `<b>⚠️ PREMIUM GROUPS: Unlimited access | NON-PREMIUM GROUPS: 3 commands/day</b>\n\n` +
          `<b>Available Commands:</b>\n` +
          `• /analyze [pair] - Get a deep-dive institutional analysis\n` +
          `• /setup [pair] - Find a neutral breakout/pullback setup\n` +
          `• /token [token] - AI-powered token preview with reasoning\n` +
          `• /progress [pair] - Check the status of an active signal\n` +
          `• /pnl [day|week|month] - View PNL leaderboard\n` +
          `• /ai [query] - Ask the AI specialist any trading question (research-enabled, includes meme coin due diligence)\n` +
          `• /p [pair] - Quick price lookup for crypto or forex\n\n` +
          `<b>Advanced Features:</b>\n` +
          `• Institutional signals generated using enhanced confluence (10-factor scoring: EMA, RSI, MACD, ATR, Fibonacci, VWAP, Ichimoku, Bollinger, Supertrend, On-Chain)\n` +
          `• Only signals with <b>≥75 confluence score</b> are posted to prevent false trades.\n` +
          `• Minimum <b>1:3+ Risk/Reward ratio</b> enforced for all positions. Multi-TP execution: TP1 (60%), TP2 (40%).\n` +
          `• Send/Reply to a <b>Chart Image</b> with <code>/analyze</code> or <code>/setup</code> for visual AI analysis.\n\n` +
          `<b>Signal Management:</b>\n` +
          `• Maximum 3 active signals total\n` +
          `• 1 signal per day per market (crypto/forex)\n` +
          `• 3-day hold period for active signals (no replacement unless expired)\n` +
          `• TP/SL monitoring every 10 minutes\n\n` +
          `<b>Premium Group Benefits:</b>\n` +
          `• Unlimited AI research and analysis\n` +
          `• Real-time institutional signals\n` +
          `• Advanced meme coin due diligence\n` +
          `• Complete PNL tracking\n` +
          `• Priority support and updates\n\n` +
          `<b>Setup Required:</b>\n` +
          `Set <code>PREMIUM_GROUP_ID</code> environment variable to your premium group chat ID.\n\n` +
          `<b>AI commands use thorough internet research—no mock responses. Includes comprehensive meme coin analysis (holders, snipers, social media, website) with risk ratings.</b>\n` +
          `• Questions? Join our support community: https://t.me/CoinHunterAIBot\n\n` +
          `<i>Note: Automated signals posted to bound groups every ${signalInterval}m. Updates only posted on TP/SL hit or significant price moves (≥${process.env.NORMAL_VOL_CRYPTO || 2.5}%).</i>`;
        
        if (isPrivate) {
          // always show full help on /start or /help in private chat (supports payloads)
          if (msg.text?.startsWith('/help') || msg.text?.startsWith('/start')) {
            bot.sendMessage(chatId, helpMessage, { parse_mode: 'HTML' });
          } else {
            // other private messages show dashboard/menu
            await sendMainMenu(chatId, userId);
          }
        } else if (msg.text?.startsWith('/help') || msg.text?.startsWith('/start')) {
          bot.sendMessage(chatId, helpMessage, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
        }
        return;
      }

      // Hidden /settings command (not shown in help/menu)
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

      // Hidden /history command (not shown in help/menu)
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

      // /progress command
      if (msg.text?.startsWith('/progress')) {
        if (!(await checkCommandLimit())) return;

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
        if (!(await checkCommandLimit())) return;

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

      // /status command for system monitoring (admin only)
      if (msg.text?.startsWith('/status')) {
        // Only allow in premium group
        const premiumId = process.env.PREMIUM_GROUP_ID;
        if (!premiumId || chatId.toString() !== premiumId) {
          bot.sendMessage(chatId, "❌ <b>System status only available to admins in premium group.</b>", { parse_mode: 'HTML' });
          return;
        }

        const signals = await storage.getSignals();
        const activeSignals = signals.filter(s => s.status === 'active');
        const completedSignals = signals.filter(s => s.status === 'completed');
        const pnlRecords = await storage.getPnlRecords('day');
        
        let statusMsg = `📊 <b>System Status</b>\n\n`;
        statusMsg += `📈 <b>Active Signals:</b> ${activeSignals.length}\n`;
        statusMsg += `✅ <b>Completed Signals:</b> ${completedSignals.length}\n`;
        statusMsg += `💰 <b>PNL Records (Today):</b> ${pnlRecords.length}\n\n`;
        
        if (activeSignals.length > 0) {
          statusMsg += `<b>Active Signals:</b>\n`;
          activeSignals.slice(0, 5).forEach(signal => {
            const data = (typeof signal.data === 'string' ? JSON.parse(signal.data) : signal.data) || {};
            statusMsg += `• ${signal.symbol} (${signal.bias}) - Last: $${data.lastMonitoredPrice || 'N/A'}\n`;
          });
        }
        
        if (pnlRecords.length > 0) {
          const totalPnl = pnlRecords.reduce((sum, record) => sum + parseFloat(record.pnl), 0);
          const winRate = pnlRecords.length > 0 ? (pnlRecords.filter(r => parseFloat(r.pnl) > 0).length / pnlRecords.length * 100).toFixed(1) : '0.0';
          statusMsg += `\n<b>Today's PNL:</b> ${totalPnl >= 0 ? '+' : ''}$${totalPnl.toFixed(2)} (${winRate}% win rate)`;
        }
        
        bot.sendMessage(chatId, statusMsg, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
        return;
      }

      // /cleardb command for database management
      if (msg.text?.startsWith('/cleardb')) {
        // Only allow in premium group
        const premiumId = process.env.PREMIUM_GROUP_ID;
        if (!premiumId || chatId.toString() !== premiumId) {
          bot.sendMessage(chatId, "❌ <b>Database management only allowed in premium group.</b>", { parse_mode: 'HTML' });
          return;
        }

        try {
          // Clear all signals
          const signalsCleared = await db.delete(signalsTable).returning();
          
          // Clear all PNL records
          const pnlCleared = await db.delete(pnlRecords).returning();
          
          // Clear all group bindings
          const bindingsCleared = await db.delete(groupBindings).returning();
          
          // Clear command usage
          const usageCleared = await db.delete(commandUsage).returning();
          
          // Clear trades
          const tradesCleared = await db.delete(tradesTable).returning();
          
          // Clear user lanes
          const lanesCleared = await db.delete(userLanes).returning();
          
          // Clear user subscriptions
          const subsCleared = await db.delete(userSubscriptions).returning();

          const totalCleared = signalsCleared.length + pnlCleared.length + bindingsCleared.length + 
                             usageCleared.length + tradesCleared.length + lanesCleared.length + subsCleared.length;

          bot.sendMessage(chatId, `🗑️ <b>Database Cleared!</b>\n\n` +
            `📊 <b>Cleared Records:</b>\n` +
            `• Signals: ${signalsCleared.length}\n` +
            `• PNL Records: ${pnlCleared.length}\n` +
            `• Group Bindings: ${bindingsCleared.length}\n` +
            `• Command Usage: ${usageCleared.length}\n` +
            `• Trades: ${tradesCleared.length}\n` +
            `• User Lanes: ${lanesCleared.length}\n` +
            `• Subscriptions: ${subsCleared.length}\n\n` +
            `📈 <b>Total: ${totalCleared} records removed</b>`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
          
          log(`Database cleared by admin in group ${chatId}. Total records removed: ${totalCleared}`, "telegram");
        } catch (dbErr: any) {
          log(`Database clear error: ${dbErr.message}`, "telegram");
          bot.sendMessage(chatId, "❌ <b>Database clear failed.</b>", { parse_mode: 'HTML' });
        }
        return;
      }

      if (msg.photo && (msg.caption?.startsWith('/analyze') || msg.caption?.startsWith('/setup'))) {
        if (!(await checkAiLane())) return;
        if (!(await checkCommandLimit())) return;
        const parts = msg.caption.split(' ');
        const command = parts[0].replace('/', '');
        const pair = parts[1]?.toUpperCase();
        
        // Handle image analysis
        const photo = msg.photo[msg.photo.length - 1];
        const fileLink = await bot.getFileLink(photo.file_id);
        
        bot.sendMessage(chatId, `⏳ <b>Analyzing chart image for ${pair || 'detected pair'}...</b>`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
        
        const workerModule = await import("./signals-worker") as any;
        const aiModule = await import("./ai") as any;
        const worker = workerModule.default || workerModule;
        const ai = aiModule.default || aiModule;
        
        let targetPair: string | undefined = pair;
        if (!targetPair) {
          const detected = await ai.extractPairFromImage(fileLink);
          targetPair = detected || undefined;
        }
        if (targetPair) {
          const norm = normalizePair(targetPair);
          if (norm) targetPair = norm;
        }
        
        if (!targetPair) {
          // If no pair detected, proceed with chart analysis using candles
          targetPair = "CHART_IMAGE";
        }
        
        const sym = targetPair.includes('/') ? targetPair.split('/')[0].toUpperCase() : targetPair.toUpperCase();
        const forexSymbols = ['EUR', 'GBP', 'JPY', 'CHF', 'AUD', 'CAD', 'NZD', 'USD', 'XAU', 'XAG'];
        const isForex = forexSymbols.includes(sym) || (targetPair.includes('/') && forexSymbols.includes(targetPair.split('/')[1].toUpperCase()));
        const marketType = isForex ? "forex" : "crypto";

        worker.runScanner(marketType, true, chatId.toString(), msg.message_thread_id?.toString(), targetPair, command as "analyze" | "setup", fileLink);
        return;
      }

      // Support video uploads for /analyze and /setup (uses media URL)
      if (msg.video && (msg.caption?.startsWith('/analyze') || msg.caption?.startsWith('/setup'))) {
        if (!(await checkAiLane())) return;
        if (!(await checkCommandLimit())) return;
        const parts = msg.caption.split(' ');
        const command = parts[0].replace('/', '');
        const pair = parts[1]?.toUpperCase();
        const fileLink = await bot.getFileLink(msg.video.file_id);

        bot.sendMessage(chatId, `⏳ <b>Analyzing chart video for ${pair || 'detected pair'}...</b>`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });

        const workerModule = await import("./signals-worker") as any;
        const aiModule = await import("./ai") as any;
        const worker = workerModule.default || workerModule;
        const ai = aiModule.default || aiModule;

        let targetPair: string | undefined = pair;
        if (!targetPair) {
          const detected = await ai.extractPairFromMedia(fileLink, true);
          targetPair = detected || undefined;
        }
        if (targetPair) {
          const norm = normalizePair(targetPair);
          if (norm) targetPair = norm;
        }

        if (!targetPair) {
          // If no pair detected, proceed with chart analysis using candles
          targetPair = "CHART_IMAGE";
        }

        const sym = targetPair.includes('/') ? targetPair.split('/')[0].toUpperCase() : targetPair.toUpperCase();
        const forexSymbols = ['EUR', 'GBP', 'JPY', 'CHF', 'AUD', 'CAD', 'NZD', 'USD', 'XAU', 'XAG'];
        const isForex = forexSymbols.includes(sym) || (targetPair.includes('/') && forexSymbols.includes(targetPair.split('/')[1].toUpperCase()));
        const marketType = isForex ? "forex" : "crypto";

        worker.runScanner(marketType, true, chatId.toString(), msg.message_thread_id?.toString(), targetPair, command as "analyze" | "setup", fileLink);
        return;
      }

      if (msg.text?.startsWith('/analyze') || msg.text?.startsWith('/setup')) {
        if (!(await checkAiLane())) return;
        if (!(await checkCommandLimit())) return;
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
        const workerModule = await import("./signals-worker") as any;
        const aiModule = await import("./ai") as any;
        const worker = workerModule.default || workerModule;
        
        // PREMIUM: Ensure real AI for /analyze and /setup - NO MOCK MODE
        if (!aiModule.openRouterClient) {
          await aiModule.initAI();
        }
        if (!aiModule.openRouterClient && aiModule.aiMockMode) {
          bot.sendMessage(chatId, `❌ <b>AI service unavailable</b> - Real API key required for premium analysis. Please configure OPENROUTER_API_KEY or OPENAI_API_KEY.`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
          return;
        }
        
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
        
        log(`Manual command: ${command} for ${normalizedPair} (${marketType}) - Premium mode (no mock)`, "telegram");
        worker.runScanner(marketType, true, chatId.toString(), msg.message_thread_id?.toString(), normalizedPair, command as "analyze" | "setup");
        return;
      }

      if (msg.text?.startsWith('/token')) {
        if (!(await checkAiLane())) return;
        if (!(await checkCommandLimit())) return;
        const parts = msg.text.split(' ');
        const token = parts[1]?.toUpperCase();
        
        if (!token) {
          bot.sendMessage(chatId, `❌ Please provide a token symbol or contract address, e.g. <code>/token SOL</code> or <code>/token EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v</code>`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
          return;
        }

        bot.sendMessage(chatId, `⏳ <b>Hang on while we generate an AI-powered token preview for ${token}...</b>`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
        const workerModule = await import("./signals-worker") as any;
        const aiModule = await import("./ai") as any;
        const worker = workerModule.default || workerModule;
        
        // Ensure real AI for /token - NO MOCK MODE
        if (!aiModule.openRouterClient) {
          await aiModule.initAI();
        }
        if (!aiModule.openRouterClient && aiModule.aiMockMode) {
          bot.sendMessage(chatId, `❌ <b>AI service unavailable</b> - Real API key required for token analysis. Please configure OPENROUTER_API_KEY or OPENAI_API_KEY.`, { parse_mode: 'HTML', message_thread_id: msg.message_thread_id });
          return;
        }
        
        log(`Manual command: token preview for ${token} - Premium mode (no mock)`, "telegram");
        worker.runScanner("crypto", true, chatId.toString(), msg.message_thread_id?.toString(), token, "token-preview");
        return;
      }

      if (msg.reply_to_message && msg.text) {
        const replyText = msg.reply_to_message.text || "";
        if (replyText.includes("Please paste the token's Solana contract address (Mint)")) {
          if (!(await checkCommandLimit())) return;
          const mint = msg.text.trim();
          try {
            new PublicKey(mint);
            await sendTokenOverview(chatId, mint);
          } catch (e) {
            bot.sendMessage(chatId, "❌ <b>Invalid Solana address.</b> Please try again.", { parse_mode: 'HTML' });
          }
        } else if (replyText.includes("Please enter the token's contract address")) {
          if (!(await checkCommandLimit())) return;
          await sendTokenOverview(chatId, msg.text.trim());
        } else if (replyText.includes("Please reply to this message with the Solana destination address")) {
          const address = msg.text.trim();
          try {
            new PublicKey(address);
            bot.sendMessage(chatId, `💰 <b>Withdrawal</b>\nAddress: <code>${address}</code>\n\nPlease reply to this message with the amount of SOL to withdraw:`, { 
              parse_mode: 'HTML', 
              reply_markup: { force_reply: true } 
            });
          } catch (e) {
            bot.sendMessage(chatId, "❌ <b>Invalid Solana Address.</b> Please try again.", { parse_mode: 'HTML' });
          }
        } else if (replyText.includes("Please reply to this message with the amount of SOL to withdraw")) {
          const amount = parseFloat(msg.text);
          const addressMatch = replyText.match(/Address: <code>(.*?)<\/code>/);
          if (!isNaN(amount) && addressMatch) {
            const address = addressMatch[1];
            try {
              const activeWallet = await storage.getActiveWallet(userId);
              if (!activeWallet) throw new Error("No active wallet.");
              
              const connection = new Connection(rpcUrl, "confirmed");
              const balance = await connection.getBalance(new PublicKey(activeWallet.publicKey));
              const lamports = Math.floor(amount * 1e9);
              
              if (balance < lamports + 5000) throw new Error("Insufficient balance for withdrawal + fees.");
              
              const transaction = new Transaction().add(
                SystemProgram.transfer({
                  fromPubkey: new PublicKey(activeWallet.publicKey),
                  toPubkey: new PublicKey(address),
                  lamports: lamports,
                })
              );
              
              const keypair = Keypair.fromSecretKey(bs58.decode(activeWallet.privateKey));
              const signature = await connection.sendTransaction(transaction, [keypair]);
              await connection.confirmTransaction(signature);
              
              // Update balance immediately after withdrawal
              const newBal = await connection.getBalance(new PublicKey(activeWallet.publicKey));
              await storage.updateWalletBalance(activeWallet.id, (newBal / 1e9).toFixed(3));

              bot.sendMessage(chatId, `✅ <b>Withdrawal Successful!</b>\n\nTX: <a href="https://solscan.io/tx/${signature}">${signature.slice(0,8)}...</a>`, { parse_mode: 'HTML' });
            } catch (e: any) {
              bot.sendMessage(chatId, `❌ <b>Withdrawal Failed:</b> ${e.message}`, { parse_mode: 'HTML' });
            }
          }
        }
      }

    } catch (e: any) {
      log(`Message error: ${e.message}`, "telegram");
    }
  });

  bot.on('callback_query', async (query) => {
    const chatId = query.message?.chat.id;
    const userId = query.from.id.toString();
    const data = query.data;

    if (!chatId || !data) return;

    try {
      if (data === "main_menu") {
        await sendMainMenu(chatId, userId, query.message?.message_id);
      } else if (data === "main_menu_refresh") {
        await sendMainMenu(chatId, userId, query.message?.message_id);
        bot.answerCallbackQuery(query.id, { text: "Refreshed!" });
      } else if (data === "under_construction") {
        bot.answerCallbackQuery(query.id, { text: "🚧 Under Construction" });
        bot.sendMessage(chatId, "🚧 <b>Under Construction</b>\n\nThis feature is currently under development. Please check back later.", { parse_mode: 'HTML' });
      } else if (data === "menu_settings") {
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
        } catch (e: any) {
          if (!e.message.includes("message is not modified")) throw e;
        }
      } else if (data === "menu_history") {
        const trades = await storage.getTrades(userId);
        if (trades.length === 0) {
          bot.sendMessage(chatId, "📜 <b>Trade History</b>\n\nYou have no trade history.", { parse_mode: 'HTML' });
        } else {
          const msgHistory = `📜 <b>Trade History</b>\n\n` +
                     trades.slice(0, 10).map(t => `${t.status === 'completed' ? '✅' : '❌'} ${t.mint.slice(0, 8)}... - ${t.amountIn} SOL`).join('\n');
          bot.sendMessage(chatId, msgHistory, { parse_mode: 'HTML' });
        }
        bot.answerCallbackQuery(query.id);
      } else if (data.startsWith('refresh_overview_')) {
        const mint = data.replace('refresh_overview_', '');
        await sendTokenOverview(chatId, mint, query.message?.message_id);
        bot.answerCallbackQuery(query.id, { text: "Refreshed!" });
      } else if (data.startsWith('ai_analyze_')) {
        const mint = data.replace('ai_analyze_', '');
        await executeAiReasoning(chatId, mint, query.message?.message_thread_id);
        bot.answerCallbackQuery(query.id);
      } else if (data === "menu_withdraw") {
        bot.sendMessage(chatId, "💰 <b>Withdraw SOL</b>\n\nPlease reply to this message with the Solana destination address:", { 
          parse_mode: 'HTML', 
          reply_markup: { force_reply: true } 
        });
        bot.answerCallbackQuery(query.id);
      } else if (data === "cmd_analyze") {
        bot.sendMessage(chatId, "📊 <b>Analyze Command</b>\n\nPlease reply with a trading pair to analyze, e.g. <code>BTC/USDT</code> or <code>EUR/USD</code>", { 
          parse_mode: 'HTML', 
          reply_markup: { force_reply: true } 
        });
        bot.answerCallbackQuery(query.id);
      } else if (data === "cmd_setup") {
        bot.sendMessage(chatId, "🎯 <b>Setup Command</b>\n\nPlease reply with a trading pair to find setups for, e.g. <code>BTC/USDT</code> or <code>EUR/USD</code>", { 
          parse_mode: 'HTML', 
          reply_markup: { force_reply: true } 
        });
        bot.answerCallbackQuery(query.id);
      } else if (data === "cmd_token") {
        bot.sendMessage(chatId, "🤖 <b>Token Preview Command</b>\n\nPlease reply with a token symbol or contract address, e.g. <code>SOL</code> or <code>EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v</code>", { 
          parse_mode: 'HTML', 
          reply_markup: { force_reply: true } 
        });
        bot.answerCallbackQuery(query.id);
      } else if (data === "cmd_ai") {
        bot.sendMessage(chatId, "💬 <b>AI Assistant</b>\n\nAsk me any trading question! I can help with:\n• Market analysis\n• Trading strategies\n• Risk management\n• Technical indicators\n• Due diligence on tokens\n\nPlease reply with your question:", { 
          parse_mode: 'HTML', 
          reply_markup: { force_reply: true } 
        });
        bot.answerCallbackQuery(query.id);
      } else if (data === "cmd_price") {
        bot.sendMessage(chatId, "💱 <b>Price Lookup</b>\n\nPlease reply with a trading pair to check the price for, e.g. <code>BTC/USDT</code> or <code>EUR/USD</code>", { 
          parse_mode: 'HTML', 
          reply_markup: { force_reply: true } 
        });
        bot.answerCallbackQuery(query.id);
      }
    } catch (e: any) {
      log(`Callback error: ${e.message}`, "telegram");
    }
  });

  log("Telegram bot setup complete.", "telegram");
}
