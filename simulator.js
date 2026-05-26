/**
 * SimulatorEngine - Manages paper trading state, PnL tracking,
 * Stop Loss & Take Profit monitoring, and trade history persistence in LocalStorage.
 */
export class SimulatorEngine {
  constructor(initialBalance = 10000, onUpdateCallback = null) {
    this.onUpdate = onUpdateCallback;
    
    // Load state from localStorage or use defaults
    this.balance = parseFloat(localStorage.getItem('scalp_balance')) || initialBalance;
    this.history = JSON.parse(localStorage.getItem('scalp_history')) || [];
    this.activePositions = JSON.parse(localStorage.getItem('scalp_positions')) || [];
    
    this.totalWins = this.history.filter(t => t.pnl > 0).length;
    this.totalLosses = this.history.filter(t => t.pnl <= 0).length;
  }

  // Save current simulator state to LocalStorage
  saveState() {
    localStorage.setItem('scalp_balance', this.balance.toString());
    localStorage.setItem('scalp_history', JSON.stringify(this.history));
    localStorage.setItem('scalp_positions', JSON.stringify(this.activePositions));
    
    this.totalWins = this.history.filter(t => t.pnl > 0).length;
    this.totalLosses = this.history.filter(t => t.pnl <= 0).length;

    if (this.onUpdate) {
      this.onUpdate();
    }
  }

  // Reset simulator state
  resetAll(initialBalance = 10000) {
    this.balance = initialBalance;
    this.history = [];
    this.activePositions = [];
    this.saveState();
  }

  // Open a new paper trading position
  openPosition(symbol, direction, entryPrice, config) {
    // config properties: leverage (1x to 100x), riskPercent (percentage of balance to risk), slPercent, tpPercent
    const leverage = config.leverage || 10;
    const riskPercent = config.riskPercent || 2;
    
    // Position sizing: risk-based or capital allocation
    // If trade mode is normal, position is calculated carefully. 
    // In aggressive mode, leverage is higher and we allocate a larger portion of account margin.
    const riskAmount = this.balance * (riskPercent / 100);
    
    // Let's assume Stop Loss is at slPercent% distance. Position size is calculated such that if SL is hit, we lose riskAmount.
    // Distance to SL = entryPrice * (slPercent / 100)
    // Loss per unit = entryPrice * (slPercent / 100)
    // Leveraged Margin required = (Position Size in units * entryPrice) / leverage
    const slPercent = config.slPercent || 1.5;
    const tpPercent = config.tpPercent || 3.0;

    // Formula for position size based on risk: 
    // Position Size = riskAmount / (slPercent / 100)
    let positionSizeUSD = riskAmount / (slPercent / 100);
    
    // Cap position size to max available margin
    const maxAllowedUSD = this.balance * leverage * 0.95; // Use max 95% of buying power
    if (positionSizeUSD > maxAllowedUSD) {
      positionSizeUSD = maxAllowedUSD;
    }

    const marginRequired = positionSizeUSD / leverage;

    // Check if user has enough balance
    if (marginRequired > this.balance) {
      throw new Error(`Недостаточно маржи! Требуется: $${marginRequired.toFixed(2)}, доступно: $${this.balance.toFixed(2)}`);
    }

    const units = positionSizeUSD / entryPrice;
    
    // Set TP & SL prices
    const slPrice = direction === 'LONG' 
      ? entryPrice * (1 - (slPercent / 100))
      : entryPrice * (1 + (slPercent / 100));

    const tpPrice = direction === 'LONG'
      ? entryPrice * (1 + (tpPercent / 100))
      : entryPrice * (1 - (tpPercent / 100));

    const newPosition = {
      id: Date.now().toString(),
      symbol: symbol.toUpperCase(),
      direction: direction.toUpperCase(), // LONG or SHORT
      entryPrice: entryPrice,
      currentPrice: entryPrice,
      units: units,
      sizeUSD: positionSizeUSD,
      margin: marginRequired,
      leverage: leverage,
      sl: slPrice,
      tp: tpPrice,
      pnl: 0,
      pnlPercent: 0,
      time: Math.floor(Date.now() / 1000)
    };

    // Deduct margin from balance (or keep it locked in active trades)
    this.balance -= marginRequired;
    this.activePositions.push(newPosition);
    this.saveState();

    return newPosition;
  }

  // Update active positions with the latest ticker price
  updatePrices(symbol, currentPrice) {
    let stateChanged = false;
    const closedPositions = [];

    // Loop through positions from back to front for safe splicing
    for (let i = this.activePositions.length - 1; i >= 0; i--) {
      const pos = this.activePositions[i];
      if (pos.symbol !== symbol.toUpperCase()) continue;

      pos.currentPrice = currentPrice;
      
      // Calculate PnL
      // Long: (Current Price - Entry Price) * Units * Leverage (already accounted for in Units relative to margin)
      // Actually: PnL = DirectionFactor * (CurrentPrice - EntryPrice) * Units
      const dirFactor = pos.direction === 'LONG' ? 1 : -1;
      pos.pnl = dirFactor * (currentPrice - pos.entryPrice) * pos.units;
      pos.pnlPercent = (pos.pnl / pos.margin) * 100;

      // Check conditions: Take Profit, Stop Loss, or Liquidation
      let shouldClose = false;
      let closeReason = 'MANUAL';
      let exitPrice = currentPrice;

      // 1. Stop Loss hit
      if (pos.direction === 'LONG' && currentPrice <= pos.sl) {
        shouldClose = true;
        closeReason = 'СТОП-ЛОСС';
        exitPrice = pos.sl; // Filled at SL target
      } else if (pos.direction === 'SHORT' && currentPrice >= pos.sl) {
        shouldClose = true;
        closeReason = 'СТОП-ЛОСС';
        exitPrice = pos.sl;
      }
      
      // 2. Take Profit hit
      else if (pos.direction === 'LONG' && currentPrice >= pos.tp) {
        shouldClose = true;
        closeReason = 'ТЕЙК-ПРОФИТ';
        exitPrice = pos.tp;
      } else if (pos.direction === 'SHORT' && currentPrice <= pos.tp) {
        shouldClose = true;
        closeReason = 'ТЕЙК-ПРОФИТ';
        exitPrice = pos.tp;
      }

      // 3. Liquidation check (if loss is 100% of margin)
      else if (pos.pnlPercent <= -100) {
        shouldClose = true;
        closeReason = 'ЛИКВИДАЦИЯ';
        exitPrice = pos.direction === 'LONG' 
          ? pos.entryPrice * (1 - (1 / pos.leverage))
          : pos.entryPrice * (1 + (1 / pos.leverage));
      }

      if (shouldClose) {
        this.closePositionAtIndex(i, exitPrice, closeReason);
        stateChanged = true;
        closedPositions.push({
          direction: pos.direction,
          pnl: pos.pnl,
          reason: closeReason
        });
      } else {
        stateChanged = true; // Prices updated
      }
    }

    if (stateChanged) {
      this.saveState();
    }

    return closedPositions; // Return any automatically closed positions for notifications
  }

  // Close position manually
  closePosition(positionId) {
    const index = this.activePositions.findIndex(p => p.id === positionId);
    if (index !== -1) {
      const pos = this.activePositions[index];
      const closedInfo = this.closePositionAtIndex(index, pos.currentPrice, 'ВРУЧНУЮ');
      this.saveState();
      return closedInfo;
    }
    return null;
  }

  // Core index-based close
  closePositionAtIndex(index, exitPrice, reason) {
    const pos = this.activePositions[index];
    
    // Recalculate final PnL at exit price
    const dirFactor = pos.direction === 'LONG' ? 1 : -1;
    const finalPnL = dirFactor * (exitPrice - pos.entryPrice) * pos.units;
    
    // Return margin + PnL back to balance
    const payout = pos.margin + finalPnL;
    this.balance += Math.max(0, payout); // Cannot return less than 0 (liquidated)

    const closedPosition = {
      id: pos.id,
      symbol: pos.symbol,
      direction: pos.direction,
      entryPrice: pos.entryPrice,
      exitPrice: exitPrice,
      leverage: pos.leverage,
      margin: pos.margin,
      pnl: finalPnL,
      pnlPercent: (finalPnL / pos.margin) * 100,
      reason: reason,
      openTime: pos.time,
      closeTime: Math.floor(Date.now() / 1000)
    };

    // Remove from active list
    this.activePositions.splice(index, 1);
    
    // Add to history
    this.history.unshift(closedPosition);
    if (this.history.length > 50) {
      this.history.pop();
    }

    return closedPosition;
  }

  // Get Win Rate percentage
  getWinRate() {
    const totalTrades = this.history.length;
    if (totalTrades === 0) return 0;
    const wins = this.history.filter(t => t.pnl > 0).length;
    return (wins / totalTrades) * 100;
  }

  // Get Net PnL
  getNetPnL() {
    return this.history.reduce((sum, trade) => sum + trade.pnl, 0);
  }
}
