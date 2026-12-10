import { MarketDataFetcher } from './market.js';
import { NewsSentimentEngine } from './news.js';
import { SimulatorEngine } from './simulator.js';

// DOM элементы
const assetSelect = document.getElementById('asset-select');
const globalSentimentVal = document.getElementById('global-sentiment-val');
const connectionDot = document.getElementById('connection-dot');
const connectionStatusText = document.getElementById('connection-status-text');

const balanceInput = document.getElementById('balance-input');
const leverageSlider = document.getElementById('leverage-slider');
const leverageVal = document.getElementById('leverage-val');
const riskSlider = document.getElementById('risk-slider');
const riskVal = document.getElementById('risk-val');
const resetBalanceBtn = document.getElementById('reset-balance-btn');

const statNetPnl = document.getElementById('stat-net-pnl');
const statWinRate = document.getElementById('stat-win-rate');
const historyLogList = document.getElementById('history-log-list');

const chartContainer = document.getElementById('chart-container');
const livePriceTicker = document.getElementById('live-price-ticker');

const signalCircleEl = document.getElementById('signal-circle-el');
const signalValueTxt = document.getElementById('signal-value-txt');
const signalScoreBadge = document.getElementById('signal-score-badge');

const metricEntryVal = document.getElementById('metric-entry-val');
const metricTpVal = document.getElementById('metric-tp-val');
const metricSlVal = document.getElementById('metric-sl-val');
const metricMarginVal = document.getElementById('metric-margin-val');

const buyActionBtn = document.getElementById('buy-action-btn');
const sellActionBtn = document.getElementById('sell-action-btn');

const activePositionsCount = document.getElementById('active-positions-count');
const activePositionsContainer = document.getElementById('active-positions-container');

const newsListEl = document.getElementById('news-list-el');
const injectNewsBtn = document.getElementById('inject-news-btn');

// Переменные состояния
let tradingMode = 'normal'; // normal или aggressive
let activeSymbol = 'BTCUSDT';
let currentPrice = 0;
let signalRecommendation = 'ЖДАТЬ';
let targetEntryPrice = 0;
let targetTP = 0;
let targetSL = 0;

// Параметры профилей торговли
const modeConfigs = {
  normal: {
    tpPercent: 1.2,
    slPercent: 0.6,
    techThreshold: 4.5,
    maxLeverage: 20
  },
  aggressive: {
    tpPercent: 3.0,
    slPercent: 1.2,
    techThreshold: 2.5,
    maxLeverage: 100
  }
};

// ----------------------------------------------------
// 1. Настройка графика (TradingView Lightweight Charts)
// ----------------------------------------------------
let chart;
let candlestickSeries;
let ema9Series;
let ema21Series;
let bbUpperSeries;
let bbLowerSeries;

function initChart() {
  chart = LightweightCharts.createChart(chartContainer, {
    layout: {
      background: { type: 'solid', color: 'transparent' },
      textColor: '#7f8fa4',
      fontFamily: "'JetBrains Mono', monospace",
      fontSize: 11
    },
    grid: {
      vertLines: { color: 'rgba(255, 255, 255, 0.03)' },
      horzLines: { color: 'rgba(255, 255, 255, 0.03)' }
    },
    crosshair: {
      mode: LightweightCharts.CrosshairMode.Normal,
      vertLine: {
        color: 'rgba(0, 240, 255, 0.3)',
        width: 1,
        style: 1
      },
      horzLine: {
        color: 'rgba(0, 240, 255, 0.3)',
        width: 1,
        style: 1
      }
    },
    rightPriceScale: {
      borderColor: 'rgba(255, 255, 255, 0.06)',
      alignLabels: true
    },
    timeScale: {
      borderColor: 'rgba(255, 255, 255, 0.06)',
      timeVisible: true,
      secondsVisible: false
    }
  });

  // Добавление серий данных
  candlestickSeries = chart.addCandlestickSeries({
    upColor: '#00ff88',
    downColor: '#ff3366',
    borderDownColor: '#ff3366',
    borderUpColor: '#00ff88',
    wickDownColor: '#ff3366',
    wickUpColor: '#00ff88'
  });

  ema9Series = chart.addLineSeries({
    color: '#00f0ff',
    lineWidth: 1.5,
    title: 'EMA 9'
  });

  ema21Series = chart.addLineSeries({
    color: '#8a2be2',
    lineWidth: 1.5,
    title: 'EMA 21'
  });

  bbUpperSeries = chart.addLineSeries({
    color: 'rgba(243, 186, 47, 0.45)',
    lineWidth: 1,
    lineStyle: 2, // Пунктир
    title: 'BB Upper'
  });

  bbLowerSeries = chart.addLineSeries({
    color: 'rgba(243, 186, 47, 0.45)',
    lineWidth: 1,
    lineStyle: 2, // Пунктир
    title: 'BB Lower'
  });

  // Автоматическое масштабирование при изменении размеров контейнера
  const resizeObserver = new ResizeObserver(entries => {
    if (entries.length === 0 || entries[0].contentRect.width === 0) return;
    const { width, height } = entries[0].contentRect;
    chart.resize(width, height);
  });
  resizeObserver.observe(chartContainer);
}

// Заполнение графика котировками и значениями индикаторов
function updateChartData(candles, indicators) {
  if (!candles || candles.length === 0) return;

  candlestickSeries.setData(candles);

  const ema9Data = [];
  const ema21Data = [];
  const bbUpperData = [];
  const bbLowerData = [];

  for (let i = 0; i < candles.length; i++) {
    const time = candles[i].time;
    
    if (indicators.ema9 && indicators.ema9[i] !== undefined) {
      ema9Data.push({ time, value: indicators.ema9[i] });
    }
    if (indicators.ema21 && indicators.ema21[i] !== undefined) {
      ema21Data.push({ time, value: indicators.ema21[i] });
    }
    if (indicators.bb && indicators.bb.upper && indicators.bb.upper[i] !== undefined) {
      bbUpperData.push({ time, value: indicators.bb.upper[i] });
    }
    if (indicators.bb && indicators.bb.lower && indicators.bb.lower[i] !== undefined) {
      bbLowerData.push({ time, value: indicators.bb.lower[i] });
    }
  }

  ema9Series.setData(ema9Data);
  ema21Series.setData(ema21Data);
  bbUpperSeries.setData(bbUpperData);
  bbLowerSeries.setData(bbLowerData);
}

// ----------------------------------------------------
// 2. Инициализация модулей и обработка событий
// ----------------------------------------------------
const marketFetcher = new MarketDataFetcher(activeSymbol, handleMarketUpdate);
const newsEngine = new NewsSentimentEngine(handleNewsUpdate);
const simulator = new SimulatorEngine(10000, handleSimulatorUpdate);

// Обновление котировок, пересчет сигналов, апдейт симулятора
function handleMarketUpdate(data) {
  // Статус WebSocket-соединения в шапке
  if (data.isConnected) {
    connectionDot.className = 'dot connected';
    connectionDot.style.backgroundColor = '';
    connectionDot.style.boxShadow = '';
    connectionStatusText.textContent = 'В эфире';
  } else if (data.isSimulated) {
    connectionDot.className = 'dot connected';
    connectionDot.style.backgroundColor = 'var(--accent-cyan)';
    connectionDot.style.boxShadow = '0 0 10px var(--accent-cyan)';
    connectionStatusText.textContent = 'Симуляция';
  } else {
    connectionDot.className = 'dot';
    connectionDot.style.backgroundColor = '';
    connectionDot.style.boxShadow = '';
    connectionStatusText.textContent = 'Подключение...';
  }

  if (!data.lastCandle) return;

  currentPrice = data.lastCandle.close;
  
  // Количество знаков после запятой в зависимости от актива
  const decimalCount = currentPrice > 100 ? 2 : currentPrice > 1 ? 4 : 6;
  livePriceTicker.textContent = `$${currentPrice.toFixed(decimalCount)}`;

  // Отрисовка свечей на графике
  updateChartData(data.candles, data.indicators);

  // Обновление цены в симуляторе и проверка авто-выхода по TP/SL
  const closedTrades = simulator.updatePrices(activeSymbol, currentPrice);
  if (closedTrades.length > 0) {
    closedTrades.forEach(trade => {
      showToastNotification(`Сделка закрыта по сигналу ${trade.reason}: (${trade.pnl >= 0 ? '+' : ''}$${trade.pnl.toFixed(2)})`);
    });
  }

  // Расчет рекомендации на вход
  updateScalpingRecommendation(data.indicators.sentimentScore);
}

// Вывод новостной ленты и расчет индекса настроений
function handleNewsUpdate(data) {
  const score = data.sentimentScore;
  let text = 'Нейтральное';
  let colorClass = '';

  if (score > 0.4) {
    text = 'Активно бычье';
    colorClass = 'green';
  } else if (score > 0.1) {
    text = 'Бычье';
    colorClass = 'green';
  } else if (score < -0.4) {
    text = 'Активно медвежье';
    colorClass = 'red';
  } else if (score < -0.1) {
    text = 'Медвежье';
    colorClass = 'red';
  }

  globalSentimentVal.textContent = `${text} (${score.toFixed(2)})`;
  globalSentimentVal.className = `sentiment-val ${colorClass}`;

  // Вывод списка новостей
  newsListEl.innerHTML = '';
  if (data.articles.length === 0) {
    newsListEl.innerHTML = '<div class="empty-state">Нет доступных новостей</div>';
    return;
  }

  data.articles.forEach(art => {
    const timeStr = new Date(art.time * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const isSimulatedTag = art.isSimulated ? `<span class="news-sentiment-badge neutral">СОБЫТИЕ</span>` : '';
    
    // Перевод тега сентимента для отображения в ленте
    let sentimentText = 'Нейтрально';
    if (art.sentiment === 'positive') sentimentText = 'Бычий';
    if (art.sentiment === 'negative') sentimentText = 'Медвежий';

    const item = document.createElement('div');
    item.className = 'news-item';
    item.innerHTML = `
      <div class="news-meta">
        <span class="news-source">${art.source} • ${timeStr}</span>
        <span class="news-sentiment-badge ${art.sentiment}">${sentimentText}</span>
      </div>
      <a class="news-title" href="${art.url}" target="_blank">${art.title}</a>
      ${isSimulatedTag}
    `;
    newsListEl.appendChild(item);
  });
}

// Перерисовка панелей симулятора при изменении состояния баланса/сделок
function handleSimulatorUpdate() {
  balanceInput.value = simulator.balance.toFixed(2);
  
  // Расчет и отрисовка чистой прибыли
  const netPnL = simulator.getNetPnL();
  statNetPnl.textContent = `${netPnL >= 0 ? '+' : ''}$${netPnL.toFixed(2)}`;
  statNetPnl.className = `stat-val ${netPnL >= 0 ? 'green' : 'red'}`;

  // Отрисовка Win Rate
  const winRate = simulator.getWinRate();
  statWinRate.textContent = `${winRate.toFixed(1)}%`;
  statWinRate.className = `stat-val ${winRate >= 50 ? 'green' : (winRate > 0 ? 'red' : '')}`;

  renderActivePositions();
  renderHistoryLogs();
}

// Отрисовка активных сделок
function renderActivePositions() {
  activePositionsCount.textContent = simulator.activePositions.length;
  
  if (simulator.activePositions.length === 0) {
    activePositionsContainer.innerHTML = `
      <div class="empty-state">
        <i class="fa-solid fa-folder-open"></i>
        <span>Нет открытых позиций</span>
      </div>
    `;
    return;
  }

  activePositionsContainer.innerHTML = '';
  
  simulator.activePositions.forEach(pos => {
    const decimals = pos.entryPrice > 100 ? 2 : pos.entryPrice > 1 ? 4 : 6;
    const card = document.createElement('div');
    card.className = `position-card ${pos.direction.toLowerCase()}`;
    card.innerHTML = `
      <div class="pos-header">
        <span class="pos-direction">${pos.direction === 'LONG' ? 'LONG (ПОКУПКА)' : 'SHORT (ПРОДАЖА)'} ${pos.leverage}x</span>
        <button class="pos-close-btn" data-id="${pos.id}"><i class="fa-solid fa-xmark"></i> Закрыть</button>
      </div>
      <div class="pos-details">
        <div>Актив: <span>${pos.symbol}</span></div>
        <div>Вход: <span>$${pos.entryPrice.toFixed(decimals)}</span></div>
        <div>Размер: <span>$${pos.sizeUSD.toFixed(2)}</span></div>
        <div>Маржа: <span>$${pos.margin.toFixed(2)}</span></div>
        <div>TP: <span>$${pos.tp.toFixed(decimals)}</span></div>
        <div>SL: <span>$${pos.sl.toFixed(decimals)}</span></div>
      </div>
      <div class="pos-pnl-row">
        <span>PnL:</span>
        <span class="pos-pnl ${pos.pnl >= 0 ? 'green' : 'red'}">
          ${pos.pnl >= 0 ? '+' : ''}$${pos.pnl.toFixed(2)} (${pos.pnlPercent.toFixed(1)}%)
        </span>
      </div>
    `;

    // Закрытие позиции вручную
    card.querySelector('.pos-close-btn').addEventListener('click', (e) => {
      const posId = e.currentTarget.getAttribute('data-id');
      const closed = simulator.closePosition(posId);
      if (closed) {
        showToastNotification(`Сделка закрыта вручную: $${closed.pnl.toFixed(2)}`);
      }
    });

    activePositionsContainer.appendChild(card);
  });
}

// Отрисовка истории закрытых сделок
function renderHistoryLogs() {
  if (simulator.history.length === 0) {
    historyLogList.innerHTML = '<div class="empty-state">Нет закрытых сделок</div>';
    return;
  }

  historyLogList.innerHTML = '';
  simulator.history.forEach(trade => {
    const item = document.createElement('div');
    item.className = `history-item ${trade.pnl >= 0 ? 'win' : 'loss'}`;
    
    const profitSign = trade.pnl >= 0 ? '+' : '';
    item.innerHTML = `
      <div>${trade.symbol} (${trade.direction === 'LONG' ? 'LONG' : 'SHORT'})</div>
      <div>${trade.reason}</div>
      <div class="history-pnl ${trade.pnl >= 0 ? 'win' : 'loss'}">
        ${profitSign}$${trade.pnl.toFixed(2)}
      </div>
    `;
    historyLogList.appendChild(item);
  });
}

// ----------------------------------------------------
// 3. Логика генератора сигналов скальпинга
// ----------------------------------------------------
function updateScalpingRecommendation(techScore) {
  if (currentPrice === 0) return;

  const config = modeConfigs[tradingMode];
  
  // Объединяем технические индикаторы с индексом настроения новостей (новости вносят до 3 баллов из 10)
  const newsWeight = 3.0;
  const combinedScore = techScore + (newsEngine.sentimentScore * newsWeight);

  let recommend = 'ЖДАТЬ';
  let cssClass = '';

  if (combinedScore >= config.techThreshold + 2.0) {
    recommend = 'АКТИВНО ПОКУПАТЬ';
    cssClass = 'buy';
  } else if (combinedScore >= config.techThreshold) {
    recommend = 'ПОКУПКА';
    cssClass = 'buy';
  } else if (combinedScore <= -(config.techThreshold + 2.0)) {
    recommend = 'АКТИВНО ПРОДАВАТЬ';
    cssClass = 'sell';
  } else if (combinedScore <= -config.techThreshold) {
    recommend = 'ПРОДАЖА';
    cssClass = 'sell';
  }

  signalRecommendation = recommend;

  // Отрисовка круга сигнала
  signalCircleEl.className = `signal-circle ${cssClass}`;
  signalValueTxt.textContent = recommend;
  signalScoreBadge.textContent = `Оценка: ${combinedScore.toFixed(1)}`;

  // Расчет цен TP и SL на базе спреда
  targetEntryPrice = currentPrice;

  if (recommend.includes('ПОКУПКА')) {
    targetTP = currentPrice * (1 + (config.tpPercent / 100));
    targetSL = currentPrice * (1 - (config.slPercent / 100));
  } else if (recommend.includes('ПРОДАЖА')) {
    targetTP = currentPrice * (1 - (config.tpPercent / 100));
    targetSL = currentPrice * (1 + (config.slPercent / 100));
  } else {
    // Дефолтные цели для удержания вне рынка
    targetTP = currentPrice * (1 + (config.tpPercent / 100));
    targetSL = currentPrice * (1 - (config.slPercent / 100));
  }

  const leverage = parseInt(leverageSlider.value);
  const riskPercent = parseFloat(riskSlider.value);
  const expectedMargin = (simulator.balance * (riskPercent / 100)) / (config.slPercent / 100) / leverage;

  const decimals = currentPrice > 100 ? 2 : currentPrice > 1 ? 4 : 6;
  metricEntryVal.textContent = `$${targetEntryPrice.toFixed(decimals)}`;
  metricTpVal.textContent = `$${targetTP.toFixed(decimals)}`;
  metricSlVal.textContent = `$${targetSL.toFixed(decimals)}`;
  metricMarginVal.textContent = `$${expectedMargin.toFixed(2)}`;
}

// ----------------------------------------------------
// 4. Слушатели пользовательских событий
// ----------------------------------------------------
function bindUIEvents() {
  // Смена актива в выпадающем меню
  assetSelect.addEventListener('change', async (e) => {
    activeSymbol = e.target.value;
    livePriceTicker.textContent = 'Загрузка...';
    
    // Очистка серий графика перед перезапуском
    candlestickSeries.setData([]);
    ema9Series.setData([]);
    ema21Series.setData([]);
    bbUpperSeries.setData([]);
    bbLowerSeries.setData([]);

    await marketFetcher.setSymbol(activeSymbol);
  });

  // Кнопки переключения профиля торговли (обычный / агрессивный)
  const modeButtons = document.querySelectorAll('.mode-btn');
  modeButtons.forEach(btn => {
    btn.addEventListener('click', (e) => {
      modeButtons.forEach(b => b.classList.remove('active'));
      e.target.classList.add('active');
      
      tradingMode = e.target.getAttribute('data-mode');
      
      // Обновление ограничений кредитного плеча
      const config = modeConfigs[tradingMode];
      leverageSlider.max = config.maxLeverage;
      if (parseInt(leverageSlider.value) > config.maxLeverage) {
        leverageSlider.value = config.maxLeverage;
        leverageVal.textContent = config.maxLeverage;
      }
      
      updateScalpingRecommendation(marketFetcher.indicators.sentimentScore);
    });
  });

  // Ползунки кредитного плеча и риска
  leverageSlider.addEventListener('input', (e) => {
    leverageVal.textContent = e.target.value;
    updateScalpingRecommendation(marketFetcher.indicators.sentimentScore);
  });

  riskSlider.addEventListener('input', (e) => {
    riskVal.textContent = parseFloat(e.target.value).toFixed(1);
    updateScalpingRecommendation(marketFetcher.indicators.sentimentScore);
  });

  // Сброс баланса
  resetBalanceBtn.addEventListener('click', () => {
    if (confirm('Вы действительно хотите сбросить баланс аккаунта до $10 000 и очистить историю сделок?')) {
      simulator.resetAll(10000);
      showToastNotification('Баланс аккаунта успешно сброшен!');
    }
  });

  // Кнопка принудительной генерации новости
  injectNewsBtn.addEventListener('click', () => {
    const article = newsEngine.injectBreakingNewsEvent();
    showToastNotification(`ВБРОС ЭКСТРЕННОЙ НОВОСТИ: ${article.title.substring(0, 45)}...`);
    updateScalpingRecommendation(marketFetcher.indicators.sentimentScore);
  });

  // Кнопки открытия сделок
  buyActionBtn.addEventListener('click', () => {
    executeTrade('LONG');
  });

  sellActionBtn.addEventListener('click', () => {
    executeTrade('SHORT');
  });
}

// Открытие позиции в симуляторе
function executeTrade(direction) {
  if (currentPrice === 0) {
    alert('Пожалуйста, подождите подключения к котировкам.');
    return;
  }

  const config = modeConfigs[tradingMode];
  const tradeConfig = {
    leverage: parseInt(leverageSlider.value),
    riskPercent: parseFloat(riskSlider.value),
    slPercent: config.slPercent,
    tpPercent: config.tpPercent
  };

  try {
    const pos = simulator.openPosition(activeSymbol, direction, currentPrice, tradeConfig);
    const dirText = direction === 'LONG' ? 'LONG (ПОКУПКА)' : 'SHORT (ПРОДАЖА)';
    showToastNotification(`Сделка ${dirText} успешно открыта! Маржа: $${pos.margin.toFixed(2)}`);
  } catch (error) {
    alert(error.message);
  }
}

// Создание всплывающего тост-уведомления на странице
function showToastNotification(message) {
  const container = document.body;
  const toast = document.createElement('div');
  toast.style.position = 'fixed';
  toast.style.bottom = '40px';
  toast.style.right = '24px';
  toast.style.backgroundColor = 'var(--bg-tertiary)';
  toast.style.color = 'var(--text-main)';
  toast.style.border = '1px solid var(--accent-cyan)';
  toast.style.boxShadow = '0 0 15px rgba(0, 240, 255, 0.3)';
  toast.style.borderRadius = '8px';
  toast.style.padding = '12px 18px';
  toast.style.zIndex = '999';
  toast.style.fontFamily = 'var(--font-sans)';
  toast.style.fontSize = '0.9rem';
  toast.style.fontWeight = '500';
  toast.style.display = 'flex';
  toast.style.alignItems = 'center';
  toast.style.gap = '8px';
  toast.innerHTML = `<i class="fa-solid fa-bell" style="color: var(--accent-cyan)"></i> ${message}`;
  
  container.appendChild(toast);
  
  // Плавное исчезновение и удаление из DOM
  setTimeout(() => {
    toast.style.transition = 'opacity 0.5s';
    toast.style.opacity = '0';
    setTimeout(() => {
      toast.remove();
    }, 500);
  }, 4000);
}

// ----------------------------------------------------
// 5. Первоначальный запуск приложения
// ----------------------------------------------------
async function startApp() {
  initChart();
  bindUIEvents();
  
  // Сначала инициализируем новости
  await newsEngine.init();
  
  // Запускаем подключение к котировкам Binance
  await marketFetcher.init();
  
  // Обновляем состояние симулятора
  simulator.saveState();
}

window.addEventListener('DOMContentLoaded', startApp);
