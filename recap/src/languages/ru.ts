import { formatsOf } from './formats.js'
import type { Language } from './language.js'

const formats = formatsOf('ru-RU')
const { number, percent, date, and, form } = formats
/** "с мая", "в мае" */
const OF = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря']
const IN = ['январе', 'феврале', 'марте', 'апреле', 'мае', 'июне', 'июле', 'августе', 'сентябре', 'октябре', 'ноябре', 'декабре']
/** 1 день, 2 дня, 5 дней, 1,5 дня */
const counted = (one: string, few: string, many: string) => (n: number) => form(n, { one, few, many, other: few })
const day = counted('день', 'дня', 'дней')
const step = counted('шаг', 'шага', 'шагов')
const tool = counted('ИИ-инструмент', 'ИИ-инструмента', 'ИИ-инструментов')
const helper = counted('ИИ-помощник', 'ИИ-помощника', 'ИИ-помощников')
const pull = counted('пул-реквест', 'пул-реквеста', 'пул-реквестов')
const command = counted('команда', 'команды', 'команд')
/** The same after a verb: "выполнил 21 команду". */
const commandAfter = counted('команду', 'команды', 'команд')
const merged = counted('смержен', 'смержено', 'смержено')
const Merged = counted('Смержен', 'Смержено', 'Смержено')
const times = (n: number) => `${number(n)} ${form(n, { one: 'раз', few: 'раза', many: 'раз', other: 'раза' })}`
const days = (n: number) => `${number(n)} ${day(n)}`
/** "20 из 25 дней" */
const ofDays = (n: number) => `${number(n)} ${form(n, { one: 'дня', other: 'дней' })}`
const work = (names: string[]) => (names.length > 1 ? 'работают' : 'работает')

const time = (year: number | null) => (year ? `в ${year} году` : 'за последние 30 дней')
const Time = (year: number | null) => (year ? `В ${year} году` : 'За последние 30 дней')
const mine = (year: number | null) => (year ? `Мой ${year} с ИИ` : 'Мои последние 30 дней с ИИ')

export const ru: Language = {
  ...formats,
  name: 'Русский',
  gap: ' ',
  stop: '.',
  comma: ', ',
  page: {
    language: 'Язык',
    tab: 'Ваши итоги',
    heading: year => (year ? `Ваш ${year} с ИИ` : 'Ваши 30 дней с ИИ'),
    wait: {
      title: 'Собираем ваши итоги',
      why: 'CodeBurn читает ваши ИИ-сессии на этом компьютере. В первый раз это дольше: нужно прочитать всё целиком.',
      looking: 'Ищем ваши ИИ-инструменты',
      read: (done, total) => `Прочитано ${done} из ${total}`,
      opening: 'Открываем вашу историю',
      finishing: 'Собираем всё вместе',
      empty: ['Пока не о чем вспоминать', 'За последние 30 дней не было работы с ИИ. Команда «codeburn doctor» покажет, какие инструменты находит CodeBurn.'],
      stopped: ['CodeBurn остановлен', 'Запустите «npx codeburn recap» в терминале ещё раз. Всё, что уже прочитано, сохранено.'],
    },
    size: 'Размер',
    formats: { wide: 'Широкий', post: 'Пост', story: 'Story, Reel' },
    copyImage: 'Копировать картинку',
    copied: 'Скопировано',
    saveImage: 'Сохранить картинку',
    saveVideo: 'Сохранить видео',
    play: 'Смотреть',
    pause: 'Пауза',
    style: 'Стиль',
    styles: { posters: 'Плакаты', blocks: 'Блоки', sparks: 'Искры', line: 'Одна линия', city: 'Город', arcade: 'Аркада', sentences: 'Фразы' },
    yourTitle: 'Ваше звание',
    noTitle: 'Без звания',
    music: 'Музыка',
    tunes: { house: 'Светлый хаус', deep: 'Глубокая электроника', strings: 'Быстрые струнные', snaps: 'Щелчки и духовые' },
    noMusic: 'Без музыки',
    share: 'Поделиться',
    shareOn: 'Поделиться в',
    textBefore: 'Предыдущий текст',
    nextText: 'Следующий текст',
    copyText: 'Копировать текст',
    titleOfPost: 'Заголовок',
    textOfPost: 'Текст вашего поста',
    sayHow: 'Добавить команду',
    attach: 'Добавить',
    withImage: 'С картинкой',
    withVideo: 'С видео',
    place: (name, n, all) => `${name} · ${n} из ${all}`,
    left: n => `Осталось: ${n}`,
    postOn: network => `Опубликовать в ${network}`,
    making: 'Создаём видео',
    onPhone: network => `Копирует текст и открывает меню «Поделиться» на телефоне. Выберите там ${network}.`,
    byHand: { image: 'Сохраняет картинку, копирует текст и открывает Instagram. Нажмите там + и выберите файл.', video: 'Сохраняет видео, копирует текст и открывает Instagram. Нажмите там + и выберите файл.' },
    dragVideo: network => `Сохраняет видео и открывает ${network}. Затем перетащите его туда.`,
    pasteImage: (network, key) => `Копирует картинку и открывает ${network}. Затем нажмите ${key}.`,
    imageCopied: 'Картинка скопирована. Её можно вставить куда угодно.',
    imageNotCopied: 'Браузер не разрешил скопировать картинку. Нажмите «Сохранить картинку».',
    textCopied: 'Текст скопирован.',
    textSelected: key => `Браузер не разрешил копирование. Текст выделен, нажмите ${key}.`,
    textNotCopied: 'Браузер не разрешил скопировать текст. Нажмите «Копировать текст» перед вставкой.',
    windowBlocked: 'Браузер заблокировал новое окно. Разрешите его для этой страницы и нажмите ещё раз.',
    saved: { image: 'Картинка сохранена в загрузках.', video: 'Видео сохранено в загрузках.' },
    nowByHand: 'Текст скопирован. Нажмите там +, выберите файл и вставьте текст.',
    nowPaste: key => `Теперь нажмите ${key} в посте. Появится ваша картинка.`,
    nowDrag: 'Теперь перетащите его оттуда в пост.',
    problems: {
      noVideo: 'Этот браузер не умеет сохранять видео. Сохраните картинку или откройте страницу в Chrome.',
      noMusic: 'Этот браузер не умеет сохранять музыку. Выберите «Без музыки» или откройте страницу в Chrome.',
      noSound: 'Звук на этом устройстве не запустился, поэтому фильм идёт без музыки.',
      noImage: 'Не удалось создать картинку.',
      failed: 'Не удалось создать видео.',
    },
  },
  titles: {
    conductor: { name: 'Центр управления', the: 'Центр управления', why: n => `${number(n)} ${helper(n)} за работой одновременно.` },
    closer: { name: 'Мерж-машина', the: 'Мерж-машина', why: n => `${Merged(n)} ${number(n)} ${pull(n)}.` },
    marathoner: { name: 'Вечный двигатель', the: 'Вечный двигатель', why: n => `${days(n)} подряд.` },
    collector: { name: 'Ящик инструментов', the: 'Ящик инструментов', why: n => `${n} ${tool(n)}, и все разные.` },
    delegator: { name: 'Волшебное слово', the: 'Волшебное слово', why: n => `Одно слово от меня, ${number(n)} ${step(n)} от моего ИИ.` },
    nightOwl: { name: 'Ночная сова', the: 'Ночная сова', why: n => `${percent(n)} работы пришлось на время с 22 до 5 часов.` },
    earlyBird: { name: 'Ранняя пташка', the: 'Ранняя пташка', why: n => `${percent(n)} работы пришлось на время с 5 до 9 часов.` },
    weekender: { name: 'Смена выходного дня', the: 'Смена выходного дня', why: n => `${percent(n)} работы пришлось на выходные.` },
    loyalist: { name: 'Верная душа', the: 'Верная душа', why: (n, f) => `${f.tools.top[0][1]}: ${number(n)} из ${ofDays(f.days)}.` },
    freshStart: { name: 'Первая искра', the: 'Первая искра', why: n => `${days(n)}, и это только начало.` },
    builder: { name: 'Мастерская', the: 'Мастерская', why: n => `${days(n)} работы с ИИ.` },
  },
  film: {
    title: year => (year ? `Мой ${year}` : 'Мои 30 дней'),
    withAI: 'с ИИ',
    titleWithAI: title => `${title} с ИИ`,
    facts: {
      days: ({ days: n, streak }) => ({
        lines: [days(n), 'с ИИ.', ...(streak ? [`${number(streak)} подряд.`] : [])],
        pair: [`${days(n)}.`, streak ? `${number(streak)} подряд.` : ''],
        brief: streak ? [number(streak), `${day(streak)} подряд`] : [number(n), day(n)],
        under: [`${day(n)} с ИИ`, streak ? `${number(streak)} подряд` : ''],
        row: ['', days(streak || n), streak ? ' подряд с ИИ' : ' с ИИ'],
      }),
      growth: ({ growth }) => {
        const { times: n, from } = growth!
        const before = IN[from.month - 1]
        return {
          lines: [`В ${times(n)} больше`, 'шагов ИИ', 'в день,', `чем в ${before}.`],
          brief: [`${number(n)}x`, `к темпу ${OF[from.month - 1]}`],
          under: ['больше шагов ИИ', `в день, чем в ${before}`],
          row: ['В день ', `в ${times(n)} больше шагов`, `, чем в ${before}`],
        }
      },
      tools: ({ tools: { n } }) => ({
        lines: [`${n} ${tool(n)}.`, 'Один человек.'],
        pair: [`${n} ${tool(n)}.`, 'Один человек.'],
        brief: [`${n}`, tool(n)],
        under: [tool(n), 'по числу дней'],
        row: ['', `${n} ${tool(n)}`, ' в работе'],
      }),
      main: ({ main, other }) => ({
        lines: ['Главный инструмент:', `${main!.name}.`, ...(other ? [`В ${IN[other.month - 1]}:`, `${other.toolName}.`] : [])],
        brief: [main!.name, 'мой инструмент'],
        under: ['мой инструмент', other ? `В ${IN[other.month - 1]}: ${other.toolName}` : ''],
        row: ['Чаще всего в ', main!.name, ''],
      }),
      helpers: ({ helpers: n }) => ({
        lines: ['Одновременно:', `${number(n)}`, `${helper(n)}.`],
        pair: [`${number(n)} ${helper(n)}`, 'сразу.'],
        brief: [number(n), `${helper(n)} сразу`],
        under: [helper(n), 'одновременно'],
        row: ['', `${number(n)} ${helper(n)}`, ' сразу'],
      }),
      word: ({ oneWord: n }) => ({
        lines: ['Одно слово', 'от меня.', `${number(n)} ${step(n)}`, 'от моего ИИ.'],
        pair: ['Одно слово.', `${number(n)} ${step(n)}.`],
        brief: [number(n), `${step(n)} с 1 слова`],
        under: [`${step(n)} из`, 'одного слова'],
        row: ['', `${number(n)} ${step(n)}`, ' с одного слова'],
      }),
      merged: ({ merged: n, best }) => ({
        lines: [Merged(n), number(n), `${pull(n)}.`],
        pair: [`${number(n)} PR ${merged(n)}.`, best >= 5 ? `${best} за один день.` : ''],
        brief: [number(n), `PR ${merged(n)}`],
        under: [pull(n), merged(n)],
        row: [`${Merged(n)} `, `${number(n)} ${pull(n)}`, ''],
      }),
      first: ({ right: n }) => ({
        lines: [`${n} из 100 правок`, 'верны', 'с первого раза.'],
        brief: [percent(n), 'верно с первого раза'],
        under: ['правок верны', 'с первого раза'],
        row: ['', `${percent(n)} правок`, ' верны с первого раза'],
      }),
      round: ({ round: n }) => ({
        lines: [days(n), 'по 24 часа.'],
        pair: [days(n), 'по 24 часа.'],
        brief: [number(n), `${day(n)} по 24 часа`],
        under: [`${day(n)} работы`, 'по 24 часа'],
        row: ['', 'Круглые сутки', `, ${days(n)}`],
      }),
      boss: ({ boss }) => ({
        lines: ['Я говорю с', `${boss!.talk}.`, and(boss!.work), `${work(boss!.work)}.`],
        brief: [boss!.talk, 'за главного'],
        under: ['за главного.', `${and(boss!.work)} ${work(boss!.work)}.`],
        row: ['Я говорю с ', boss!.talk, ''],
      }),
      model: ({ model }) => ({
        lines: ['Чаще всего с', `${model}.`],
        pair: ['Чаще всего с', `${model}.`],
        brief: [model, 'чаще всего'],
        under: ['чаще', 'всего'],
        row: ['Чаще всего с ', model, ''],
      }),
    },
    mainModel: 'Моя главная модель',
    onDays: days,
    oneWord: '1 слово',
    stepsFollowed: n => `и ${number(n)} ${step(n)} следом`,
    inOneDay: n => `${n} за один день`,
    daysWithEach: 'дней',
    commands: command,
    others: 'Другие',
  },
  posts: {
    names: {
      numbers: 'Цифры',
      title: 'Моё звание',
      tools: 'Инструменты',
      changed: 'Главный инструмент',
      boss: 'За главного',
      commands: 'Команды',
      oneWord: 'Одно слово',
      night: 'Ночная смена',
      weekend: 'Выходные',
      bigDay: 'Большой день',
      lastOff: 'Последний день без ИИ',
      hour: 'Самый активный час',
      onePerson: 'Один человек',
      question: 'Вопрос',
    },
    how: {
      short: 'Сделайте свои: npx codeburn recap',
      linkedin: 'Картинка собрана из моих собственных данных одной командой: npx codeburn recap',
      reddit: 'Сделано с помощью `npx codeburn recap`. Всё считается по логам на вашем компьютере.',
    },
    items: {
      days: f => days(f.days),
      withAI: f => `${days(f.days)} с ИИ`,
      inARow: f => `из них ${f.streak} подряд`,
      growth: f => `В ${times(f.growth!.times)} больше шагов ИИ в день, чем в ${IN[f.growth!.from.month - 1]}`,
      tools: ({ tools }) => `${tools.n} ${tool(tools.n)}, ${tools.top[0][1]}: ${days(tools.top[0][2])}`,
      helpers: f => `${number(f.helpers)} ${helper(f.helpers)} одновременно`,
      merged: f => `${number(f.merged)} ${pull(f.merged)} ${merged(f.merged)}`,
      best: f => `${f.best} в самый активный день`,
      commands: f => `ИИ выполнил ${number(f.commands)} ${commandAfter(f.commands)}`,
      firstTime: f => `${f.right} из 100 правок верны с первого раза`,
      hour: f => `Самый активный час: ${f.peak}:00`,
      mostly: f => `Чаще всего с ${f.model}`,
      tool: (name, n) => `${name}: ${days(n)}`,
      since: ({ month, toolName }) => `С ${OF[month - 1]}: ${toolName}`,
    },
    x: {
      numbers: (f, list) => [mine(f.whole), list, 'А как у вас?'],
      title: f => [`${mine(f.whole)}. Моё звание: «${f.who!.the}».`, f.who!.why, 'А какое звание досталось бы вам?'],
      tools: (f, list) => [`Мои ИИ-инструменты ${time(f.whole)}: ${f.tools.n}.`, list, 'А какой на первом месте у вас?'],
      changed: (_, list) => ['ИИ-инструмент, которым я пользуюсь чаще всего:', list, 'А у вас?'],
      boss: ({ boss }) => [`Я говорю с ${boss!.talk}.`, `${and(boss!.work)} ${work(boss!.work)}.`, 'Даже у моего ИИ есть менеджеры среднего звена.'],
      commands: f => [`Мой ИИ набрал ${number(f.commands)} ${commandAfter(f.commands)} ${time(f.whole)}.`, 'От меня было только «да, давай».'],
      oneWord: f => ['Одно слово от меня моему ИИ.', `${number(f.oneWord)} ${step(f.oneWord)} в ответ.`],
      night: f => [`${Time(f.whole)}: ${days(f.round)}, когда мой ИИ работал все 24 часа.`, 'В отличие от меня.'],
      weekend: () => ['Моя неделя по версии моего ИИ:', 'С понедельника по пятницу: работа\nВ субботу и воскресенье: тоже работа'],
      bigDay: f => [`${number(f.merged)} ${pull(f.merged)} ${merged(f.merged)} ${time(f.whole)}.`, `Из них ${f.best} за один день, ${date(f.bestMerge!.date)}.`, `Спасибо кофе${f.model && ` и ${f.model}`}.`],
      lastOff: f => [`Мой последний день без ИИ: ${date(f.lastOff!)}.`, `С тех пор ${days(f.streak)} подряд. Наверное, пора выйти на улицу.`],
      hour: f => [`Больше всего я работаю с ИИ в ${f.peak}:00.`, 'А у вас когда?'],
    },
    linkedin: {
      numbers: (f, list) => [`${mine(f.whole)} в цифрах:`, list, 'А вы знаете свои цифры?'],
      tools: (f, list) => [`Мои ИИ-инструменты ${time(f.whole)}: ${f.tools.n}. Чаще всего по дням:`, list, 'Какой вы открываете утром первым?'],
      onePerson: (f, list) => [`Один человек. ${number(f.helpers)} ${helper(f.helpers)} за работой одновременно.`, `Это был мой самый насыщенный момент ${time(f.whole)}. А всего:`, list, 'А сколько их работает у вас: один, несколько или целая команда?'],
      oneWord: f => [`Одно слово от меня моему ИИ. ${number(f.oneWord)} ${step(f.oneWord)} в ответ.`, 'Конечно, одно слово никогда не бывает просто одним словом. План был в сообщениях до него.', 'Какое ваше самое короткое сообщение запустило больше всего работы?'],
      night: (f, list) => [`${Time(f.whole)}: ${days(f.round)}, когда мой ИИ был активен каждый час суток.`, list, 'А вы оставили бы свой работать на ночь?'],
      question: (f, list) => [`Сколько дней вы работали с ИИ ${time(f.whole)}?`, `У меня: ${list}. Остальное на картинке.`, 'А у вас сколько?'],
    },
    reddit: {
      numbers: (f, list, short) => [`${mine(f.whole)} на одной картинке: ${short}`, 'Посчитано по логам на моём собственном компьютере:', list, 'А как у вас?'],
      title: f => [`${mine(f.whole)}, и моё звание: «${f.who!.the}». А какое досталось бы вам?`, f.who!.why, 'Остальное на картинке. Каким было бы ваше?'],
      tools: (f, list) => [`Мои ИИ-инструменты для кода ${time(f.whole)}: ${f.tools.n}. Чаще всего по дням`, 'Посчитано по логам на моём собственном компьютере:', list, 'От каких вы отказались и почему?'],
      commands: (f, list) => [`Мой ИИ выполнил ${number(f.commands)} ${commandAfter(f.commands)} в терминале ${time(f.whole)}. А ваш?`, 'Посчитано по логам на моём собственном компьютере:', list, 'Что удивило вас в ваших собственных данных?'],
      oneWord: f => [`Одно слово моему ИИ, и ${number(f.oneWord)} ${step(f.oneWord)} следом. Какой ваш самый короткий промпт запустил больше всего работы?`, 'План был в промптах до него, само слово было только сигналом к старту.', 'Каким был ваш?'],
      night: f => [`${Time(f.whole)}: ${days(f.round)}, когда мой ИИ работал круглые сутки. А вы оставляете свой работать на ночь?`, 'Здесь посчитаны дни, когда он был активен все 24 часа. Остальное на картинке.', 'Что вы поручаете ему, пока спите, и как проверяете результат утром?'],
      question: (f, list) => [`Сколько дней вы пользовались ИИ для кода ${time(f.whole)}?`, `У меня: ${list}. Остальное на картинке.`],
    },
  },
}
