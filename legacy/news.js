/**
 * Модуль новостей и анализа сентимента новостей.
 * Содержит генератор макроэкономических новостей на русском языке для симуляции волатильности.
 */
export class NewsSentimentEngine {
  constructor(onUpdateCallback = null) {
    this.onUpdate = onUpdateCallback;
    this.articles = [];
    this.sentimentScore = 0; // от -1 (медвежье) до +1 (бычье)
    
    // Ключевые слова остаются на английском для сканирования зарубежных лент новостей CryptoCompare
    this.bullishKeywords = [
      'bullish', 'buy', 'approved', 'approval', 'growth', 'gain', 'gained', 'breakout', 
      'support', 'skyrockets', 'rising', 'rises', 'surge', 'surges', 'accumulation', 
      'adoption', 'partnership', 'institutional', 'positive', 'btc to', 'high', 'rally'
    ];
    this.bearishKeywords = [
      'bearish', 'sell', 'dump', 'dumps', 'hack', 'hacked', 'scam', 'fraud', 'ban', 
      'banned', 'reject', 'rejected', 'fears', 'crash', 'crashes', 'drop', 'drops', 
      'plummets', 'investigation', 'lawsuit', 'sec', 'collapse', 'liquidated', 
      'liquidation', 'negative', 'down', 'low', 'panic', 'hacks', 'regulatory'
    ];

    // Список симулируемых событий на русском языке
    this.simulatedNewsEvents = [
      {
        title: "Глава ФРС Пауэлл объявил о неожиданном снижении процентной ставки на 50 б.п.",
        source: "Макро Рынки",
        sentiment: "positive",
        impact: 0.9,
        description: "Федеральная резервная система США неожиданно снизила ключевую ставку на 50 базисных пунктов, что спровоцировало взрывной рост рисковых активов во главе с Биткоином."
      },
      {
        title: "Комиссия по ценным бумагам США (SEC) официально одобрила первый спотовый Solana ETF",
        source: "Крипто Новости",
        sentiment: "positive",
        impact: 0.85,
        description: "Историческое решение регулятора открывает возможность для крупных институциональных вливаний в блокчейн Solana."
      },
      {
        title: "Крупный инвестор перевел 7 300 BTC ($500 млн) со старого кошелька на биржу Binance",
        source: "WhaleAlert",
        sentiment: "negative",
        impact: -0.7,
        description: "Аналитики On-chain зафиксировали движение средств с кошелька, спавшего с 2013 года, что породило панику о грядущих крупных распродажах."
      },
      {
        title: "Обнаружена критическая уязвимость в смарт-контрактах ведущих DeFi-протоколов",
        source: "КиберБезопасность",
        sentiment: "negative",
        impact: -0.8,
        description: "Аудиторы предупредили об активном эксплойте в кредитных пулах, несколько проектов приостановили работу для предотвращения кражи средств."
      },
      {
        title: "Технологический гигант Microsoft планирует включить Bitcoin в резервы компании",
        source: "Wall Street Journal",
        sentiment: "positive",
        impact: 0.95,
        description: "Совет директоров Microsoft одобрил предложение акционеров о конвертации до 2% свободных денежных средств в Биткоин в качестве защитного актива."
      },
      {
        title: "Китай ужесточает регуляторные меры против внебиржевых криптотрейдеров (OTC)",
        source: "Азиатский Вестник",
        sentiment: "negative",
        impact: -0.75,
        description: "Местные ведомства выпустили новые предупреждения для платежных систем, обслуживающих P2P-сделки, вызвав локальную волну продаж."
      },
      {
        title: "Компания MicroStrategy докупила 15 000 BTC на сумму $1,1 млрд",
        source: "Корпоративная отчетность",
        sentiment: "positive",
        impact: 0.65,
        description: "Компания Майкла Сейлора продолжает следовать стратегии накопления монет, выкупая текущие коррекции и поддерживая рынок."
      }
    ];
  }

  // Запуск
  async init() {
    await this.fetchLatestNews();
  }

  // Получение свежих новостей через API
  async fetchLatestNews() {
    // Пробуем получить новости на русском или английском
    const url = 'https://min-api.cryptocompare.com/data/v2/news/?lang=EN';
    
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error('Ошибка сети при получении новостей');
      const data = await response.json();
      
      if (data && data.Data && data.Data.length > 0) {
        this.articles = data.Data.slice(0, 15).map(article => {
          const sentiment = this.analyzeTextSentiment(article.title + ' ' + article.body);
          return {
            id: article.id,
            title: article.title, // Название остается на английском с оригинального API
            url: article.url,
            source: article.source_info.name,
            time: parseInt(article.published_on),
            sentiment: sentiment > 0.1 ? 'positive' : (sentiment < -0.1 ? 'negative' : 'neutral'),
            score: sentiment,
            description: article.body
          };
        });
        
        this.calculateOverallSentiment();
        this.triggerUpdate();
      }
    } catch (error) {
      console.error('Не удалось загрузить живые новости, используем русскоязычные заглушки:', error);
      this.injectStartingMockNews();
    }
  }

  // Базовые новости заглушки на русском языке
  injectStartingMockNews() {
    const now = Math.floor(Date.now() / 1000);
    this.articles = [
      {
        id: 101,
        title: "Биткоин консолидируется около ключевого уровня сопротивления при снижении объемов",
        url: "#",
        source: "Аналитика",
        time: now - 3600,
        sentiment: "neutral",
        score: 0.0,
        description: "Движение цены Биткоина остается в узком диапазоне, пока трейдеры ожидают публикации макроэкономических данных США на этой неделе."
      },
      {
        id: 102,
        title: "Приток капитала в спотовые Биткоин-ETF продолжается 5-й день подряд",
        url: "#",
        source: "Ведомости (Мок)",
        time: now - 7200,
        sentiment: "positive",
        score: 0.6,
        description: "Данные фондового рынка указывают на стабильный интерес институциональных инвесторов к криптовалюте, поддерживая бычьи настроения."
      },
      {
        id: 103,
        title: "Новые регуляторные проверки стейкинг-пулов в ЕС вызвали краткосрочный спад котировок",
        url: "#",
        source: "ЕвроФинансы",
        time: now - 10800,
        sentiment: "negative",
        score: -0.5,
        description: "Европейские регуляторы опубликовали новые стандарты, которые могут приравнять пулы коллективного стейкинга к ценным бумагам."
      }
    ];
    this.calculateOverallSentiment();
    this.triggerUpdate();
  }

  // Симуляция вброса экстренной новости
  injectBreakingNewsEvent() {
    const randomIndex = Math.floor(Math.random() * this.simulatedNewsEvents.length);
    const event = this.simulatedNewsEvents[randomIndex];
    const now = Math.floor(Date.now() / 1000);

    const newArticle = {
      id: Date.now(),
      title: "[СРОЧНО] " + event.title,
      url: "#",
      source: event.source,
      time: now,
      sentiment: event.sentiment,
      score: event.impact,
      description: event.description,
      isSimulated: true
    };

    this.articles.unshift(newArticle);
    
    if (this.articles.length > 15) {
      this.articles.pop();
    }

    this.calculateOverallSentiment();
    this.triggerUpdate();

    return newArticle;
  }

  // Подсчет сентимента заголовка
  analyzeTextSentiment(text) {
    const lowerText = text.toLowerCase();
    let score = 0;

    this.bullishKeywords.forEach(word => {
      const regex = new RegExp(`\\b${word}\\b`, 'gi');
      const matches = lowerText.match(regex);
      if (matches) score += matches.length * 0.2;
    });

    this.bearishKeywords.forEach(word => {
      const regex = new RegExp(`\\b${word}\\b`, 'gi');
      const matches = lowerText.match(regex);
      if (matches) score -= matches.length * 0.2;
    });

    return Math.max(-1, Math.min(1, score));
  }

  // Агрегированный подсчет настроения
  calculateOverallSentiment() {
    if (this.articles.length === 0) {
      this.sentimentScore = 0;
      return;
    }

    let totalScore = 0;
    let totalWeight = 0;

    this.articles.forEach((art, index) => {
      const weight = Math.max(0.2, 1 - (index * 0.08));
      totalScore += art.score * weight;
      totalWeight += weight;
    });

    this.sentimentScore = totalScore / totalWeight;
  }

  triggerUpdate() {
    if (this.onUpdate) {
      this.onUpdate({
        articles: this.articles,
        sentimentScore: this.sentimentScore
      });
    }
  }
}
