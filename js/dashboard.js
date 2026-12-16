import { rpc } from './api.js';

const h = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (a, b) => (b ? `${new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format((a / b) * 100)} %` : '—');
function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  return `${n} ${m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many}`;
}
let demo = false;

// Описание каждой метрики: что измеряет, как считается, откуда данные, как сверяется.
const METRICS = [
  {
    name: 'Создано поездок',
    value: (m) => m.trips_table,
    what: 'Сколько групп начали пользоваться сервисом.',
    how: 'Количество поездок.',
    src: 'events: trip_created; таблица trips.',
    recon: (m) => [m.trips_created_events, m.trips_table],
  },
  {
    name: 'Расходов в базе',
    value: (m) => m.expenses_table,
    what: 'Объём реального учёта: сколько трат внесли группы.',
    how: 'Добавленные минус удалённые расходы.',
    src: 'events: expense_added − expense_deleted; таблица expenses.',
    recon: (m) => [m.expenses_added_events - m.expenses_deleted_events, m.expenses_table],
  },
  {
    name: 'Расходы в иностранной валюте',
    value: (m) => pct(m.foreign_table, m.expenses_table),
    what: 'Насколько часто платят не в базовой валюте. Это проверка гипотезы о том, что мультивалютность важна.',
    how: 'Расходы с валютой ≠ USD / все расходы.',
    src: 'events: expense_added.props.foreign (минус удалённые); таблица expenses.currency.',
    recon: (m) => [m.foreign_added_events - m.foreign_deleted_events, m.foreign_table],
    unit: 'шт. в иностранной валюте',
  },
  {
    name: 'Оплаты «один за всех»',
    value: (m) => pct(m.pfa_table, m.expenses_table),
    what: 'Как часто один человек платит за всю группу. Именно в таких случаях долги сложнее всего считать вручную.',
    how: 'Расходы, которые делятся на всех участников поездки / все расходы.',
    src: 'events: expense_added.props.paid_for_all; таблица expenses.split_among и participants.',
    recon: (m) => [m.pfa_added_events - m.pfa_deleted_events, m.pfa_table],
    unit: 'шт. «за всех»',
  },
  {
    name: 'Дошли до расчёта долгов',
    value: (m) => pct(m.trips_with_settlement, m.trips_with_expense),
    what: 'Получают ли группы главный результат: кто кому сколько должен.',
    how: 'Поездки, где нажали «Рассчитать долги» / поездки хотя бы с одним расходом.',
    src: 'events: settlement_viewed (уникальные trip_id); таблица expenses.',
    detail: (m) => `${m.trips_with_settlement} из ${plural(m.trips_with_expense, 'поездки', 'поездок', 'поездок')} с расходами`,
  },
  {
    name: 'Поездки с перерасходом плана',
    value: (m) => pct(m.trips_over_plan, m.trips_with_plan),
    what: 'Нужен ли контроль бюджета: как часто факт превышает план хотя бы в одной категории.',
    how: 'Поездки, где сумма расходов категории > плана / поездки с заданным планом.',
    src: 'Таблицы budget_plan и expenses.amount_base.',
    detail: (m) => `${m.trips_over_plan} из ${plural(m.trips_with_plan, 'поездки', 'поездок', 'поездок')} с планом`,
  },
  {
    name: 'Отмечают переводы',
    value: (m) => pct(m.trips_with_payment ?? 0, m.trips_with_settlement),
    what: 'Пользуются ли группы закрытием долгов в сервисе: после расчёта отмечают, что деньги уже переведены.',
    how: 'Поездки, где смотрели расчёт и отметили хотя бы один перевод / поездки, где смотрели расчёт долгов.',
    src: 'events: payment_added − payment_deleted; таблица payments.',
    detail: (m) => `${m.trips_with_payment ?? 0} из ${plural(m.trips_with_settlement, 'поездки', 'поездок', 'поездок')} с расчётом`,
    recon: (m) => [(m.payments_added_events ?? 0) - (m.payments_deleted_events ?? 0), m.payments_table ?? 0],
    unit: 'переводов',
  },
  {
    name: 'Итоги доставлены в Telegram',
    tg: true,
    value: (m) => pct(m.tg.log_sent, m.tg.log_rows),
    what: 'Надёжность интеграции: сколько итогов долгов в итоге дошло до чата, с учётом повторов после ошибки.',
    how: 'Записи журнала со статусом sent / все записи журнала отправок.',
    src: 'Таблица telegram_log (статус по ответу Telegram Bot API) и events: telegram_sent.',
    detail: (m) => `Доставлено: ${m.tg.log_sent} · с ошибкой: ${m.tg.log_failed} · ждут ответа: ${m.tg.log_pending} · доставлено после повтора: ${m.tg.log_retried}`,
    recon: (m) => [m.tg.ev_sent, m.tg.log_sent],
    unit: 'доставленных',
  },
  {
    name: 'Попытки отправки в Telegram',
    tg: true,
    value: (m) => m.tg.attempts_total,
    what: 'Сколько раз сервис обращался к Telegram и сколько из этих обращений закончились ошибкой.',
    how: 'Сумма attempts по журналу; ошибки = попытки − доставленные − ожидающие.',
    src: 'telegram_log.attempts и events: telegram_requested, telegram_failed.',
    detail: (m) => `Ошибок: ${m.tg.ev_failed} · заблокировано повторов того же итога: ${m.tg.ev_duplicates}`,
    recon: (m) => [m.tg.ev_requested, m.tg.attempts_total],
    unit: 'попыток',
  },
  {
    name: 'Отправляют итог в Telegram',
    tg: true,
    value: (m) => pct(m.tg.trips_sent, m.tg.trips_with_settlement),
    what: 'Пользуются ли группы интеграцией: после расчёта долгов отправляют итог в общий чат.',
    how: 'Поездки, где итог доставлен в Telegram / поездки, где смотрели расчёт долгов.',
    src: 'telegram_log (status = sent) и events: settlement_viewed.',
    detail: (m) => `${m.tg.trips_sent} из ${plural(m.tg.trips_with_settlement, 'поездки', 'поездок', 'поездок')} с расчётом`,
  },
  {
    name: 'Ошибки сохранения',
    value: (m) => pct(m.save_failed, m.expenses_added_events + m.save_failed),
    what: 'Надёжность: как часто пользователь не смог сохранить расход.',
    how: 'expense_add_failed / (expense_added + expense_add_failed).',
    src: 'events (клиент отправляет событие ошибки, при обрыве связи досылает его позже).',
    detail: (m) => `Сбоев: ${m.save_failed} · отклонённого ввода: ${m.validation_errors}`,
  },
  {
    name: 'Заблокированные дубли и запреты',
    value: (m) => m.duplicates_blocked + m.view_only_blocked,
    what: 'Работает ли защита: повторная отправка формы не создаёт дубль, а ссылка для просмотра не даёт ничего изменить.',
    how: 'Сумма событий duplicate_blocked и view_only_blocked.',
    src: 'events.',
    detail: (m) => `Повторов: ${m.duplicates_blocked} · попыток изменить по ссылке просмотра: ${m.view_only_blocked}`,
  },
];

async function load() {
  const status = document.getElementById('status');
  status.textContent = 'Загружаем…';
  try {
    const [m, events, tg, tgLog] = await Promise.all([
      rpc('get_metrics', { p_demo: demo }),
      rpc('get_events', { p_demo: demo, p_limit: 50 }),
      // интеграция с Telegram: если функции ещё не созданы в базе, панель работает без этих блоков
      rpc('get_telegram_stats', { p_demo: demo }).catch(() => null),
      rpc('get_telegram_log', { p_demo: demo, p_limit: 30 }).catch(() => null),
    ]);
    m.tg = tg;
    render(m, events, tgLog);
    status.textContent = `Обновлено ${new Date(m.generated_at).toLocaleString('ru-RU')}`;
  } catch (err) {
    status.textContent = err.message;
  }
}

const TG_STATUS = { sent: '✓ доставлено', failed: '✕ ошибка', pending: '… ждём ответа' };

function render(m, events, tgLog) {
  document.getElementById('metrics').innerHTML = METRICS.filter((d) => !d.tg || m.tg).map((d) => {
    let recon = '';
    if (d.recon) {
      const [a, b] = d.recon(m);
      recon = `<div class="recon ${a === b ? 'ok' : 'bad'}">Сверка: по событиям ${a}, по таблице ${b}${d.unit ? ' ' + d.unit : ''} — ${a === b ? 'совпадает ✓' : 'расходится ✗'}</div>`;
    }
    return `<article class="metric">
      <h2>${d.name}</h2>
      <div class="value">${d.value(m)}</div>
      ${d.detail ? `<div class="detail">${h(d.detail(m))}</div>` : ''}
      <dl><dt>Что измеряет</dt><dd>${d.what}</dd><dt>Как считается</dt><dd>${d.how}</dd><dt>Откуда данные</dt><dd>${d.src}</dd></dl>
      ${recon}
    </article>`;
  }).join('');

  const cur = Object.entries(m.currencies || {}).sort((a, b) => b[1] - a[1]);
  const max = Math.max(1, ...cur.map((c) => c[1]));
  document.getElementById('currencies').innerHTML = cur.length
    ? cur.map(([c, n]) => `<div><b>${c}</b><span class="bar"><i style="width:${(n / max) * 100}%"></i></span><span>${n}</span></div>`).join('')
    : '<p class="muted">Нет расходов.</p>';

  document.getElementById('events').innerHTML = events.length
    ? events.map((e) => `<tr><td>${e.id}</td><td>${new Date(e.created_at).toLocaleString('ru-RU')}</td>
        <td>${h(e.event_type)}${e.is_demo ? ' <span class="badge badge-demo">уч.</span>' : ''}</td>
        <td><code>${h(e.trip || '—')}</code></td><td><code>${h(JSON.stringify(e.props))}</code></td></tr>`).join('')
    : '<tr><td colspan="5" class="muted">Событий пока нет.</td></tr>';

  const tgCard = document.getElementById('tg-log-card');
  tgCard.hidden = !tgLog;
  if (tgLog) {
    document.getElementById('tg-log').innerHTML = tgLog.length
      ? tgLog.map((r) => `<tr class="tg-${r.status}">
          <td>${r.id}</td><td>${new Date(r.created_at).toLocaleString('ru-RU')}</td>
          <td><code>${h(r.trip)}</code>${r.is_demo ? ' <span class="badge badge-demo">уч.</span>' : ''}</td>
          <td>${TG_STATUS[r.status] || h(r.status)}</td><td>${r.attempts}</td>
          <td>${r.message_id ?? '—'}</td>
          <td>${r.error ? h(r.error) + (r.test_error ? ' <span class="muted">(учебная проверка)</span>' : '') : '—'}</td>
          <td>${r.text ? `<details><summary>текст</summary><pre>${h(r.text)}</pre></details>` : '<span class="muted">скрыт</span>'}</td>
        </tr>`).join('')
      : '<tr><td colspan="8" class="muted">Отправок пока не было.</td></tr>';
  }
}

document.querySelectorAll('[data-demo]').forEach((b) => b.addEventListener('click', () => {
  demo = JSON.parse(b.dataset.demo);
  document.querySelectorAll('[data-demo]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  load();
}));
document.getElementById('refresh').addEventListener('click', load);
load();
