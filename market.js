/**
 * MarketDataFetcher - Manages real-time data from BYBIT REST API and WebSockets
 * and computes technical analysis indicators (EMA, RSI, Bollinger Bands, MACD).
 * Bybit is fully accessible in Russia and CIS regions without requiring a VPN.
 * Automatically falls back to a realistic local simulation if connections are blocked or offline.
 */
export class MarketDataFetcher {
  constructor(symbol = 'BTCUSDT', onUpdateCallback = null) {
    this.symbol = symbol.toUpperCase();
    this.onUpdate = onUpdateCallback;
    this.candles = []; // Format: { time: Date, open, high, low, close, volume }
    this.indicators = {
      ema9: null,
      ema21: null,
      rsi14: null,
      bb: { upper: null, middle: null, lower: null },
      macd: { macdLine: null, signalLine: null, histogram: null },
      sentimentScore: 0 // Overall technical score from -10 to +10
    };
    this.ws = null;
    this.isConnecting = false;
    this.isSimulatedFeed = false;
    this.simInterval = null;
    this.pingInterval = null;
    this.connectionTimeout = null;
  }

  // Set symbol and restart streams
  async setSymbol(newSymbol) {
    this.symbol = newSymbol.toUpperCase();
    this.disconnect();
    this.candles = [];
    await this.init();
  }

  // Initialize: Fetch history and connect websocket
  async init() {
    this.isConnecting = true;
    try {
      await this.fetchHistory();
      this.calculateIndicators();
      this.connectWebSocket();
    } catch (error) {
      console.error('Failed to initialize market data:', error);
      this.startLocalSimulation();
    } finally {
      this.isConnecting = false;
    }
  }

  // Fetch historical 1-minute candles from Bybit V5 REST API
  async fetchHistory() {
    const limit = 150;
    // Bybit V5 Kline endpoint
    const url = `https://api.bybit.com/v5/market/kline?category=linear&symbol=${this.symbol}&interval=1&limit=${limit}`;
    
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
      const json = await response.json();
      
      if (json.retCode !== 0 || !json.result || !json.result.list) {
        throw new Error(`Bybit API returned error: ${json.retMsg}`);
      }

      // Bybit returns list sorted newest first. Reverse to have oldest first (ascending time)
      const rawList = json.result.list.reverse();
      
      this.candles = rawList.map(item => ({
        time: Math.floor(parseInt(item[0]) / 1000), // Convert ms timestamp to seconds
        open: parseFloat(item[1]),
        high: parseFloat(item[2]),
        low: parseFloat(item[3]),
        close: parseFloat(item[4]),
        volume: parseFloat(item[5])
      }));
      
      console.log(`Loaded ${this.candles.length} historical candles from Bybit for ${this.symbol}`);
    } catch (error) {
      console.error('Error fetching Bybit history, falling back to mock history generator:', error);
      this.generateMockHistory();
    }
  }

  // Fallback history generator
  generateMockHistory() {
    const limit = 150;
    const now = Math.floor(Date.now() / 1000);
    let basePrice = this.symbol.startsWith('BTC') ? 68000 : this.symbol.startsWith('ETH') ? 3500 : this.symbol.startsWith('SOL') ? 150 : this.symbol.startsWith('BNB') ? 580 : 1.08;
    
    this.candles = [];
    for (let i = limit; i > 0; i--) {
      const time = now - (i * 60);
      const volatility = basePrice * 0.0015;
      const open = basePrice + (Math.random() - 0.5) * volatility;
      const close = open + (Math.random() - 0.5) * volatility;
      const high = Math.max(open, close) + Math.random() * volatility * 0.5;
      const low = Math.min(open, close) - Math.random() * volatility * 0.5;
      
      this.candles.push({ time, open, high, low, close, volume: Math.random() * 100 });
      basePrice = close;
    }
  }

  // Connect to Bybit Public V5 WebSocket stream
  connectWebSocket() {
    const wsUrl = `wss://stream.bybit.com/v5/public/linear`;
    
    this.disconnectTimers();
    this.isSimulatedFeed = false;

    // Timeout: if no open connection in 2.5 seconds, start simulation fallback
    this.connectionTimeout = setTimeout(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        console.warn('Bybit WebSocket connection is slow/blocked. Starting local simulation...');
        this.startLocalSimulation();
      }
    }, 2500);
    
    try {
      this.ws = new WebSocket(wsUrl);
    } catch (e) {
      console.error('Failed to create Bybit WebSocket:', e);
      this.startLocalSimulation();
      return;
    }

    this.ws.onopen = () => {
      console.log(`Bybit WebSocket connected. Subscribing to ${this.symbol}...`);
      clearTimeout(this.connectionTimeout);
      
      if (this.simInterval) {
        clearInterval(this.simInterval);
        this.simInterval = null;
      }
      this.isSimulatedFeed = false;

      // Subscribe payload for Bybit V5 klines
      const subscribePayload = {
        op: 'subscribe',
        args: [`kline.1.${this.symbol}`]
      };
      
      this.ws.send(JSON.stringify(subscribePayload));
      
      // Periodically send ping to prevent Bybit from closing connection (keep-alive)
      this.pingInterval = setInterval(() => {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ op: 'ping' }));
        }
      }, 20000);

      this.triggerUpdate(true);
    };

    this.ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      
      // Ignore ping/pong responses
      if (message.ret_msg === 'pong' || message.op === 'ping') return;

      // Check if it's the kline topic we subscribed to
      if (message.topic && message.topic.startsWith('kline.1.') && message.data) {
        const kline = message.data[0];
        
        const newCandle = {
          time: Math.floor(kline.start / 1000), // Start time in seconds
          open: parseFloat(kline.open),
          high: parseFloat(kline.high),
          low: parseFloat(kline.low),
          close: parseFloat(kline.close),
          volume: parseFloat(kline.volume)
        };

        const isClosed = kline.confirm; // True if candle is fully closed (1m passed)
        
        if (this.candles.length > 0) {
          const lastIndex = this.candles.length - 1;
          // If it's the same candle minute, update it
          if (this.candles[lastIndex].time === newCandle.time) {
            this.candles[lastIndex] = newCandle;
          } else {
            // New minute starts
            this.candles.push(newCandle);
            if (this.candles.length > 200) {
              this.candles.shift();
            }
          }
        } else {
          this.candles.push(newCandle);
        }

        this.calculateIndicators();
        
        if (this.onUpdate) {
          this.onUpdate({
            symbol: this.symbol,
            lastCandle: newCandle,
            isClosed: isClosed,
            candles: this.candles,
            indicators: this.indicators,
            isConnected: true,
            isSimulated: false
          });
        }
      }
    };

    this.ws.onerror = (error) => {
      console.error('Bybit WebSocket Error:', error);
      clearTimeout(this.connectionTimeout);
      if (!this.isSimulatedFeed) {
        this.startLocalSimulation();
      }
    };

    this.ws.onclose = () => {
      console.log('Bybit WebSocket closed');
      this.disconnectTimers();
      
      if (!this.isSimulatedFeed) {
        this.startLocalSimulation();
      }

      // Auto-reconnect try after 10 seconds
      setTimeout(() => {
        if (!this.ws || this.ws.readyState === WebSocket.CLOSED) {
          console.log('Attempting to reconnect to Bybit WebSocket...');
          this.connectWebSocket();
        }
      }, 10000);
    };
  }

  // Start local price simulation if offline or blocked
  startLocalSimulation() {
    if (this.isSimulatedFeed) return;
    this.isSimulatedFeed = true;
    console.log('Local price simulation mode started.');

    if (this.candles.length === 0) {
      this.generateMockHistory();
    }

    this.disconnectTimers();

    this.simInterval = setInterval(() => {
      if (this.candles.length === 0) return;

      const lastIndex = this.candles.length - 1;
      const lastCandle = this.candles[lastIndex];
      const nowSec = Math.floor(Date.now() / 1000);

      const basePrice = lastCandle.close;
      const volatility = basePrice * 0.0006; 
      const drift = (Math.random() - 0.5) * volatility;
      const newPrice = basePrice + drift;

      let updatedCandle;
      let isClosed = false;

      // Candle duration: 60 seconds
      if (nowSec >= lastCandle.time + 60) {
        isClosed = true;
        updatedCandle = {
          time: lastCandle.time + 60,
          open: lastCandle.close,
          high: Math.max(lastCandle.close, newPrice),
          low: Math.min(lastCandle.close, newPrice),
          close: newPrice,
          volume: Math.random() * 5 + 2
        };
        this.candles.push(updatedCandle);
        if (this.candles.length > 200) {
          this.candles.shift();
        }
      } else {
        updatedCandle = {
          ...lastCandle,
          close: newPrice,
          high: Math.max(lastCandle.high, newPrice),
          low: Math.min(lastCandle.low, newPrice),
          volume: lastCandle.volume + Math.random() * 0.2
        };
        this.candles[lastIndex] = updatedCandle;
      }

      this.calculateIndicators();

      if (this.onUpdate) {
        this.onUpdate({
          symbol: this.symbol,
          lastCandle: updatedCandle,
          isClosed: isClosed,
          candles: this.candles,
          indicators: this.indicators,
          isConnected: false,
          isSimulated: true
        });
      }
    }, 1000);
  }

  disconnectTimers() {
    if (this.connectionTimeout) {
      clearTimeout(this.connectionTimeout);
      this.connectionTimeout = null;
    }
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
    if (this.simInterval) {
      clearInterval(this.simInterval);
      this.simInterval = null;
    }
  }

  // Disconnect WebSocket and stop loops
  disconnect() {
    this.disconnectTimers();
    this.isSimulatedFeed = false;
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.onerror = null;
      this.ws.close();
      this.ws = null;
    }
  }

  triggerUpdate(isConnected) {
    if (this.onUpdate) {
      this.onUpdate({
        symbol: this.symbol,
        lastCandle: this.candles.length > 0 ? this.candles[this.candles.length - 1] : null,
        isClosed: false,
        candles: this.candles,
        indicators: this.indicators,
        isConnected: isConnected,
        isSimulated: this.isSimulatedFeed
      });
    }
  }

  // Calculate Technical Indicators
  calculateIndicators() {
    if (this.candles.length < 50) return;

    const prices = this.candles.map(c => c.close);
    
    // 1. EMA (9)
    this.indicators.ema9 = this.calculateEMA(prices, 9);
    
    // 2. EMA (21)
    this.indicators.ema21 = this.calculateEMA(prices, 21);
    
    // 3. RSI (14)
    this.indicators.rsi14 = this.calculateRSI(prices, 14);
    
    // 4. Bollinger Bands (20, 2)
    this.indicators.bb = this.calculateBollingerBands(prices, 20, 2);

    // 5. MACD (12, 26, 9)
    this.indicators.macd = this.calculateMACD(prices, 12, 26, 9);

    // 6. Combine Indicators into a Technical Score
    this.indicators.sentimentScore = this.computeTechnicalScore();
  }

  // Helper: EMA
  calculateEMA(prices, period) {
    const k = 2 / (period + 1);
    let ema = [];
    
    let sma = 0;
    for (let i = 0; i < period; i++) {
      sma += prices[i];
    }
    sma = sma / period;
    ema[period - 1] = sma;

    for (let i = period; i < prices.length; i++) {
      ema[i] = prices[i] * k + ema[i - 1] * (1 - k);
    }
    return ema;
  }

  // Helper: RSI
  calculateRSI(prices, period = 14) {
    let rsi = [];
    let gains = [];
    let losses = [];

    for (let i = 1; i < prices.length; i++) {
      const difference = prices[i] - prices[i - 1];
      gains.push(difference > 0 ? difference : 0);
      losses.push(difference < 0 ? -difference : 0);
    }

    let avgGain = gains.slice(0, period).reduce((a, b) => a + b, 0) / period;
    let avgLoss = losses.slice(0, period).reduce((a, b) => a + b, 0) / period;

    rsi[period] = avgLoss === 0 ? 100 : 100 - (100 / (1 + (avgGain / avgLoss)));

    for (let i = period + 1; i < prices.length; i++) {
      avgGain = (avgGain * (period - 1) + gains[i - 1]) / period;
      avgLoss = (avgLoss * (period - 1) + losses[i - 1]) / period;

      rsi[i] = avgLoss === 0 ? 100 : 100 - (100 / (1 + (avgGain / avgLoss)));
    }

    return rsi;
  }

  // Helper: Bollinger Bands
  calculateBollingerBands(prices, period = 20, multiplier = 2) {
    let upper = [];
    let middle = [];
    let lower = [];

    for (let i = period - 1; i < prices.length; i++) {
      const slice = prices.slice(i - period + 1, i + 1);
      const sum = slice.reduce((a, b) => a + b, 0);
      const mean = sum / period;
      
      const variance = slice.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / period;
      const stdDev = Math.sqrt(variance);

      middle[i] = mean;
      upper[i] = mean + multiplier * stdDev;
      lower[i] = mean - multiplier * stdDev;
    }

    return { upper, middle, lower };
  }

  // Helper: MACD
  calculateMACD(prices, shortPeriod = 12, longPeriod = 26, signalPeriod = 9) {
    const shortEMA = this.calculateEMA(prices, shortPeriod);
    const longEMA = this.calculateEMA(prices, longPeriod);
    
    let macdLine = [];
    for (let i = 0; i < prices.length; i++) {
      if (shortEMA[i] !== undefined && longEMA[i] !== undefined) {
        macdLine[i] = shortEMA[i] - longEMA[i];
      }
    }

    const validMacdLine = macdLine.filter(val => val !== undefined);
    const startIndex = macdLine.findIndex(val => val !== undefined);
    const signalEMA = this.calculateEMA(validMacdLine, signalPeriod);

    let signalLine = [];
    let histogram = [];

    for (let i = 0; i < prices.length; i++) {
      const validIndex = i - startIndex;
      if (macdLine[i] !== undefined && signalEMA[validIndex] !== undefined) {
        signalLine[i] = signalEMA[validIndex];
        histogram[i] = macdLine[i] - signalLine[i];
      }
    }

    return { macdLine, signalLine, histogram };
  }

  // Compute indicators score
  computeTechnicalScore() {
    const len = this.candles.length;
    if (len < 50) return 0;

    const currentPrice = this.candles[len - 1].close;
    const ema9 = this.indicators.ema9[len - 1];
    const ema21 = this.indicators.ema21[len - 1];
    const rsi = this.indicators.rsi14[len - 1];
    const bb = {
      upper: this.indicators.bb.upper[len - 1],
      middle: this.indicators.bb.middle[len - 1],
      lower: this.indicators.bb.lower[len - 1]
    };
    const macd = {
      line: this.indicators.macd.macdLine[len - 1],
      sig: this.indicators.macd.signalLine[len - 1],
      hist: this.indicators.macd.histogram[len - 1]
    };

    let score = 0;

    // 1. EMA Trend alignment
    if (ema9 && ema21) {
      if (currentPrice > ema9 && ema9 > ema21) {
        score += 3;
      } else if (currentPrice < ema9 && ema9 < ema21) {
        score -= 3;
      } else if (ema9 > ema21) {
        score += 1;
      } else if (ema9 < ema21) {
        score -= 1;
      }
    }

    // 2. RSI Overbought/Oversold
    if (rsi) {
      if (rsi < 25) {
        score += 3;
      } else if (rsi < 35) {
        score += 1.5;
      } else if (rsi > 75) {
        score -= 3;
      } else if (rsi > 65) {
        score -= 1.5;
      }
    }

    // 3. Bollinger Bands Boundaries
    if (bb.upper && bb.lower) {
      const range = bb.upper - bb.lower;
      const pct = (currentPrice - bb.lower) / range;

      if (pct <= 0.05) {
        score += 2.5;
      } else if (pct <= 0.2) {
        score += 1;
      } else if (pct >= 0.95) {
        score -= 2.5;
      } else if (pct >= 0.8) {
        score -= 1;
      }
    }

    // 4. MACD alignment
    if (macd.hist !== undefined) {
      if (macd.hist > 0) {
        score += macd.line > 0 ? 1.5 : 0.75;
      } else if (macd.hist < 0) {
        score -= macd.line < 0 ? 1.5 : 0.75;
      }
    }

    return Math.max(-10, Math.min(10, score));
  }
}
