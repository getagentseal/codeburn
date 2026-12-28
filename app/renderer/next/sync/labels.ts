import { localeTag } from '../../i18n'
import type { Category } from '../../../../src/sharing/sync-types'

const localized: Record<string, string[]> = {
  'Usage and statistics': ['使用量と統計', '사용량 및 통계', '用量与统计', '用量與統計'],
  'Every 5 minutes': ['5分ごと', '5분마다', '每 5 分钟', '每 5 分鐘'],
  'Quick sync': ['クイック同期', '빠른 동기화', '快速同步', '快速同步'],
  'Full history': ['すべての履歴', '전체 기록', '完整历史记录', '完整歷史記錄'],
  'Every 15 minutes while running. Git and optimization scans run daily when enabled.': [
    '起動中は15分ごと。Git と最適化の分析は有効時に毎日実行します。',
    '실행 중 15분마다 동기화합니다. Git 및 최적화 분석은 활성화 시 매일 실행합니다.',
    '运行时每 15 分钟同步。启用后，每天执行 Git 和优化分析。',
    '執行時每 15 分鐘同步。啟用後，每天執行 Git 和最佳化分析。',
  ],
  'Full sync': ['完全同期', '전체 동기화', '完整同步', '完整同步'],
  'Automatic sync': ['自動同期', '자동 동기화', '自动同步', '自動同步'],
  Sync: ['同期', '동기화', '同步', '同步'],
  Resume: ['再開', '다시 시작', '恢复', '繼續'],
  Pause: ['一時停止', '일시 정지', '暂停', '暫停'],
  'Device sync': ['デバイス同期', '기기 동기화', '设备同步', '裝置同步'],
  'Check sync': ['同期を確認', '동기화 확인', '检查同步', '檢查同步'],
  'Syncing…': ['同期中…', '동기화 중…', '正在同步…', '同步中…'],
  'Last sync ': ['最終同期 ', '마지막 동기화 ', '上次同步 ', '上次同步 '],
  'No data': ['データなし', '데이터 없음', '无数据', '無資料'],
  Refresh: ['更新', '새로 고침', '刷新', '重新整理'],
  'Git history': ['Git 履歴', 'Git 기록', 'Git 历史记录', 'Git 歷史記錄'],
  'Monthly optimizations': ['月別の最適化', '월별 최적화', '每月优化', '每月最佳化'],
  'Monthly reports by computer': ['コンピュータ別の月次レポート', '컴퓨터별 월간 보고서', '各计算机月报', '各電腦月報'],
  'distinct commits across computers': ['件の一意のコミット', '개의 고유 커밋', '个不同的提交', '個不同的提交'],
  'duplicates excluded': ['件の重複を除外', '개 중복 제외', '个重复项已排除', '個重複項已排除'],
  'This computer': ['このコンピュータ', '이 컴퓨터', '本机', '這台電腦'],
  'Awaiting analysis': ['分析待ち', '분석 대기 중', '等待分析', '等待分析'],
  Month: ['月', '월', '月份', '月份'],
  'Lines kept / added': ['残存行 / 追加行', '유지 / 추가 행', '保留行 / 新增行', '保留行 / 新增行'],
  'Productive / reverted / abandoned sessions': [
    '成果あり / 取り消し / 放棄したセッション',
    '성과 / 되돌림 / 중단 세션',
    '有效 / 已撤销 / 已放弃的会话',
    '有效 / 已復原 / 已放棄的工作階段',
  ],
  Findings: ['検出事項', '분석 결과', '分析结果', '分析結果'],
  'Potential savings': ['削減見込み', '예상 절감액', '预计节省', '預計節省'],
}
export const say = (en: string, fr: string) => {
  const locale = localeTag()
  if (locale.startsWith('fr')) return fr
  const index = ['ja', 'ko', 'zh-CN', 'zh-TW'].indexOf(locale)
  return localized[en]?.[index] ?? en
}
export const label = (k: Category) =>
  ({
    git: say('Git history', 'Historique Git'),
    archive: say('Monthly optimizations', 'Optimisations mensuelles'),
    accounts: say('Anonymous account IDs', 'Identifiants de compte pseudonymes'),
    stories: say('Recap activity', 'Activité du récap'),
    delivery: say('PR delivery', 'Suivi des PR'),
    observations: say('Prompt costs and comparable edits', 'Coûts par prompt et modifications comparables'),
    actions: say('Tool actions', 'Actions des outils'),
    hours: say('Hourly activity', 'Activité horaire'),
    quality: say('Quality metrics', 'Indicateurs de qualité'),
    prompts: say('User prompts', 'Prompts utilisateur'),
    replies: say('Assistant responses', 'Réponses de l’assistant'),
    usage: say('Daily usage', 'Usage quotidien'),
    sessions: say('Session summaries', 'Résumés des sessions'),
    models: say('Models', 'Modèles'),
    tools: say('Tools', 'Outils'),
    tasks: say('Tasks', 'Tâches'),
    projects: say('Project names', 'Noms des projets'),
    branches: say('Git branches', 'Branches Git'),
    pulls: say('Repositories and PRs', 'Dépôts et PR'),
    results: say('Edits and one-shot results', 'Modifications et réussites au premier essai'),
    optimize: say('Optimization findings', 'Pistes d’optimisation'),
  })[k]
export const hint = (k: Category) =>
  ({
    git: say(
      'Daily local scan of commits, retained lines and session outcomes over twelve months',
      'Analyse quotidienne des commits, lignes conservées et résultats des sessions sur douze mois',
    ),
    archive: say(
      'Daily scan of past months, scores and estimated savings',
      'Analyse quotidienne des mois passés, scores et économies estimées',
    ),
    accounts: say(
      'Links sessions by hashed account or configuration. No email.',
      'Relie les sessions par empreinte de compte ou configuration, sans adresse e-mail.',
    ),
    stories: say(
      'Step times, models, helper activity and one-word counts, without message text',
      'Heures des étapes, modèles, délégations et prompts d’un mot, sans texte',
    ),
    delivery: say('Opening, reviews, follow-up pushes and merge times', 'Ouvertures, revues, poussées et heures de fusion'),
    observations: say(
      'Numeric samples by model, session, tool and task, without text',
      'Mesures par modèle, session, outil et tâche, sans texte',
    ),
    actions: say(
      'Names and counts of tools, skills, MCP servers and helpers. With hours, helper activity. No arguments.',
      'Noms et compteurs des outils, skills, serveurs MCP et assistants. Avec horaires, activité des assistants. Aucun argument.',
    ),
    hours: say('Costs and calls by hour on the source computer', 'Coûts et appels par heure du Mac source'),
    quality: say(
      'Retries, edits, corrections and work patterns',
      'Tentatives, modifications, autocorrections et habitudes de travail',
    ),
    prompts: say('Actual text you typed in Claude Code and Codex', 'Texte saisi dans Claude Code et Codex'),
    replies: say('Visible text including quoted prompts and code', 'Texte visible pouvant inclure du code et des extraits de prompts'),
    usage: say('Daily cost, calls and token counts including cache', 'Coût, appels et tokens par jour, cache inclus'),
    sessions: say(
      'Opaque IDs, start and end times, calls, costs and tokens',
      'Identifiants opaques, dates, horaires, appels, coûts et tokens',
    ),
    models: say('Model labels and usage', 'Noms et utilisation des modèles'),
    tools: say('Provider names and usage', 'Noms et utilisation des fournisseurs'),
    tasks: say('Cost by task category', 'Coût par catégorie de tâche'),
    projects: say('Folder names may identify clients', 'Les noms de dossiers peuvent identifier des clients'),
    branches: say('Branch names can reveal internal tickets', 'Les branches peuvent révéler des tickets internes'),
    pulls: say('GitHub repositories and PR numbers', 'Dépôts GitHub et numéros de PR'),
    results: say('Daily edit counts', 'Nombre de modifications par jour'),
    optimize: say('Current finding IDs, impact and potential savings', 'Identifiants, impact et économies possibles à ce jour'),
  })[k]
