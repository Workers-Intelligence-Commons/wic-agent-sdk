// Ordinary scripts on ordinary amounts of data: what a model writes to read, sort and search the
// answers it gets. All of them must pass at the default limits wherever the engine runs, with the
// results JavaScript gives, so that no protection is ever tightened at their cost. Each is a
// function that needs nothing around it: its own source is the script, and calling it here gives
// what the script must return.

import { DEFAULT_SCRIPT_LIMITS } from '../../src/script-job.ts'
import { type EngineCase, equal, job, START } from './engine-suite.ts'

/** Functions the engine has and that the types of this repository do not know yet. */
type Sets = Set<unknown> &
  Record<'union' | 'intersection' | 'difference', (other: object) => Set<unknown>> &
  Record<'isSubsetOf', (other: object) => boolean>
type Grouping = {
  groupBy: <A>(items: readonly A[], key: (item: A) => string) => Record<string, A[]>
}

/** A large answer of a tool, as text. */
export const ANSWER = JSON.stringify(
  Array.from({ length: 8000 }, (_, i) => ({
    id: i,
    from: `person${(i * 7919) % 211}@example.org`,
    subject: `Report ${(i * 104_729) % 8000} of the week`,
    date: new Date(1_700_000_000_000 + ((i * 7_777_777) % 31_536_000) * 1000).toISOString(),
    labels: ['inbox', i % 3 === 0 ? 'work' : 'home'],
    size: (i * 31) % 9973,
  })),
)

export const ORDINARY: Record<string, (answer: string) => unknown> = {
  'reads the lines of a text one after the other': () => {
    const text = `${'x'.repeat(50)}\n`.repeat(4000)
    const lines = []
    for (let from = 0; from < text.length;) {
      const end = text.indexOf('\n', from)
      lines.push(text.slice(from, end))
      from = end + 1
    }
    return [text.length, lines.length, lines[3999]]
  },
  'reads the lines of a text from its end': () => {
    const text = Array.from({ length: 4000 }, (_, i) => `line ${i} ${'y'.repeat(40)}`).join('\n')
    const last = []
    let end = text.length
    while (end > 0) {
      const start = text.lastIndexOf('\n', end - 1)
      last.push(text.substring(start + 1, end).trim())
      end = start
    }
    return [last.length, last[0], last[3999]]
  },
  'reads a text character by character': () => {
    const text = 'name = "a value", other = 12; '.repeat(4000)
    let words = 0
    let quoted = ''
    for (let i = 0; i < text.length; i++) {
      if (text.startsWith('name', i)) words++
      if (text[i] === '"') quoted = text.slice(i + 1, text.indexOf('"', i + 1))
      if (text.charAt(i) === '"') i = text.indexOf('"', i + 1)
    }
    return [words, quoted]
  },
  'empties a queue from its start': () => {
    const queue = Array.from({ length: 15_000 }, (_, i) => i)
    let sum = 0
    while (queue.length > 0) sum += queue.shift() ?? 0
    return sum
  },
  'walks a graph with a queue': () => {
    const next = Array.from({ length: 10_000 }, (_, i) => [(i * 2 + 1) % 10_000, (i + 1) % 10_000])
    const seen = new Set([0])
    const queue = [0]
    while (queue.length > 0) {
      for (const n of next[queue.shift() ?? 0] ?? []) {
        if (seen.has(n)) continue
        seen.add(n)
        queue.push(n)
      }
    }
    return seen.size
  },
  'searches a sentence in a long text': () => {
    const text = 'The committee met again, and nothing new was said about it. '.repeat(16_400)
    const sentence = `The committee met again, and ${'nothing else was said about the budget, '.repeat(6)}`
    const whole = text + sentence
    return [
      sentence.length,
      whole.length,
      whole.indexOf(sentence),
      text.includes(sentence),
      whole.lastIndexOf(sentence),
      whole.split(sentence).length,
      whole.replace(sentence, '[$&]').length,
      whole.replaceAll(sentence, '').length,
    ]
  },
  'searches many words in a long text': () => {
    const text = 'alpha beta gamma delta epsilon zeta eta theta '.repeat(4000)
    let found = 0
    for (let i = 0; i < 100; i++) if (text.includes(`${i % 2 ? 'theta' : 'iota'} ${i}`)) found++
    return [found, text.toLowerCase().indexOf('ALPHA'.toLowerCase(), 1000)]
  },
  'parses, filters and shortens a large answer': (answer) => {
    const mails = JSON.parse(answer) as { subject: string; labels: string[]; size: number }[]
    const work = mails.filter((m) => m.labels.includes('work') && m.size > 9000)
    return work.slice(0, 20).map(({ subject, size }) => ({ subject, size }))
  },
  'writes a large answer again': (answer) => {
    const mails = JSON.parse(answer) as { id: number; from: string }[]
    const short = JSON.stringify(mails.map(({ id, from }) => ({ id, from: from.toUpperCase() })))
    return [short.length, short.slice(0, 80)]
  },
  'sorts by text, by number and by date': (answer) => {
    type Mail = { id: number; from: string; date: string; size: number }
    const mails = JSON.parse(answer) as Mail[]
    const by = (compare: (a: Mail, b: Mail) => number) =>
      mails
        .toSorted(compare)
        .map((m) => m.id)
        .slice(0, 5)
    return [
      by((a, b) => a.from.localeCompare(b.from) || a.id - b.id),
      by((a, b) => b.size - a.size || a.id - b.id),
      by((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime() || a.id - b.id),
      mails.map((m) => m.date).toSorted()[0],
      mails.map((m) => m.size).toSorted()[10],
    ]
  },
  'groups, counts and joins': (answer) => {
    const mails = JSON.parse(answer) as { from: string; size: number; date: string }[]
    const groups: Record<string, typeof mails> = {}
    for (const m of mails) (groups[m.from] ??= []).push(m)
    const months = new Map<string, number>()
    for (const m of mails) {
      const month = m.date.slice(0, 7)
      months.set(month, (months.get(month) ?? 0) + m.size)
    }
    const totals = Object.entries(groups).map(([from, own]) => ({
      from,
      count: own.length,
      size: own.reduce((sum, m) => sum + m.size, 0),
    }))
    const top = totals.toSorted((a, b) => b.size - a.size || (a.from < b.from ? -1 : 1)).slice(0, 5)
    return [top, Object.fromEntries([...months].toSorted()), Object.keys(groups).length]
  },
  'finds rows of one list in another': () => {
    const known = Array.from({ length: 5000 }, (_, i) => `ref-${i * 3}`)
    const rows = Array.from({ length: 1000 }, (_, i) => ({ ref: `ref-${i * 7}`, n: i }))
    return [
      rows.filter((r) => known.includes(r.ref)).length,
      rows.filter((r) => known.indexOf(r.ref) >= 0).length,
      rows.filter((r) => known.find((k) => k === r.ref)).length,
    ]
  },
  'removes what is repeated and compares lists': () => {
    const left = Array.from({ length: 20_000 }, (_, i) => `k${i % 7000}`)
    const right = new Set(Array.from({ length: 5000 }, (_, i) => `k${i * 2}`))
    const once = [...new Set(left)]
    const short = left.slice(0, 1500)
    return [
      once.length,
      once.filter((k) => right.has(k)).length,
      (new Set(left) as Sets).intersection(right).size,
      (new Set(left) as Sets).union(new Map([['other', 1]])).size,
      short.filter((k, i) => short.indexOf(k) === i).length,
    ]
  },
  'reads a table written as text': () => {
    const rows = Array.from({ length: 5000 }, (_, i) => `${i}; "city ${i % 40}" ;${i / 4}`)
    const table = `id;city;value\n${rows.join('\r\n')}\n`
    const [head = '', ...lines] = table.split('\n')
    const names = head.split(';')
    const read = lines
      .filter((l) => l.trim() !== '')
      .map((l) => {
        const cells = l.split(';').map((c) => c.trim().replace(/^"|"$/g, ''))
        return Object.fromEntries(names.map((n, i) => [n, cells[i]]))
      })
    const sum = read.reduce((s, r) => s + Number(r['value']), 0)
    return [read.length, read[41], sum, parseFloat('1.5kg'), parseInt('12px', 10)]
  },
  'counts the words of a text': () => {
    const text = 'The cat, the dog; and THE bird. It is 5n o’clock! '.repeat(3000)
    const counts: Record<string, number> = {}
    for (const word of text.toLowerCase().match(/[\p{L}\d]+/gu) ?? []) {
      counts[word] = (counts[word] ?? 0) + 1
    }
    return Object.entries(counts).toSorted((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
  },
  'cleans a page with patterns': () => {
    const page = '<div class="a"><p>Hello &amp; <b>you</b></p>\n\n\n</div>'.repeat(3000)
    const text = page
      .replace(/<[^>]+>/g, ' ')
      .replaceAll('&amp;', '&')
      .replace(/\s+/g, ' ')
      .trim()
    const links = [...page.matchAll(/class="(\w+)"/g)].map((m) => m[1])
    return [text.length, text.slice(0, 40), links.length, page.split(/<\/div>/).length]
  },
  'takes the matches of a pattern one by one': () => {
    const text = 'id=12 name=ann\n'.repeat(6000)
    const pattern = /id=(\d+)/g
    let sum = 0
    for (let m = pattern.exec(text); m; m = pattern.exec(text)) sum += Number(m[1])
    let rest = text.slice(0, 30_000)
    let cut = 0
    while (/^id=\d/.test(rest)) {
      rest = rest.replace(/^.*\n/, '')
      cut++
    }
    return [sum, cut]
  },
  'searches with a pattern made of many names': () => {
    const names = Array.from({ length: 1000 }, (_, i) => `person${i}x`)
    const text = Array.from({ length: 400 }, (_, i) => `seen: person${i * 5}x today`).join('. ')
    return [names.join('|').length, text.match(new RegExp(names.join('|'), 'g'))?.length]
  },
  'works by batches and by pages': () => {
    const all = Array.from({ length: 20_000 }, (_, i) => ({ i }))
    const sums = []
    for (let at = 0; at < all.length; at += 50) {
      sums.push(all.slice(at, at + 50).reduce((s, x) => s + x.i, 0))
    }
    const left = all.slice()
    let batches = 0
    while (left.length > 0) {
      left.splice(-100)
      batches++
    }
    const front: number[] = []
    for (let i = 0; i < 3000; i++) front.unshift(i)
    return [sums.length, sums[399], batches, front[0], front.at(-1)]
  },
  'puts long texts together': () => {
    let html = ''
    for (let i = 0; i < 10_000; i++) html += `<li>${String(i).padStart(6, '0')}</li>`
    const parts = html.split('</li>').concat(['end'])
    return [html.length, parts.length, parts.join('').length, encodeURIComponent(html).length]
  },
  'merges and copies many objects': () => {
    const people = Array.from({ length: 4000 }, (_, i) => ({ id: i, name: `n${i}` }))
    const ages = new Map(people.map((p) => [p.id, (p.id * 13) % 90]))
    const merged = people.map((p) => Object.assign({}, p, { age: ages.get(p.id) }))
    const kept = merged.map((p) =>
      Object.fromEntries(Object.entries(p).filter(([k]) => k !== 'name')),
    )
    return [
      kept[7],
      Object.keys((Object as unknown as Grouping).groupBy(merged, (p) => String(p.age))).length,
    ]
  },
  'reads bytes': () => {
    const coded = btoa('some bytes to read '.repeat(5000))
    const bytes = Uint8Array.from(atob(coded), (c) => c.charCodeAt(0))
    let sum = 0
    for (const b of bytes) sum = (sum + b) % 65_521
    return [bytes.length, sum, bytes.slice(0, 4).join(), new Uint8Array([1, 2]).indexOf(2)]
  },
  'computes with numbers': () => {
    const primes = Array<boolean>(200_000).fill(true)
    for (let i = 2; i * i < primes.length; i++) {
      if (primes[i]) for (let j = i * i; j < primes.length; j += i) primes[j] = false
    }
    const values = Array.from({ length: 10_000 }, (_, i) => (i * 7919) % 10_007)
    const sorted = values.toSorted((a, b) => a - b)
    return [primes.filter(Boolean).length - 2, sorted[5000], Math.max(...values)]
  },
  'gets the results of JavaScript from the rarer functions': () => {
    class Pile extends Array<unknown> {}
    const pile = Pile.from([1, [2, [3]]])
    const holes = [1, , 3] // oxlint-disable-line no-sparse-arrays
    return [
      pile.flat().constructor.name,
      pile.flat(Infinity).length,
      pile.flatMap((x) => [x, x]).constructor.name,
      pile.flatMap((x) => [x, x]).length,
      pile.concat([4]).constructor.name,
      [holes.flat().length, 1 in holes.concat([4]), holes.indexOf(undefined)],
      [holes.includes(undefined), [Number.NaN].includes(Number.NaN), [1, 2, 1].lastIndexOf(1, -2)],
      [
        [1, 2, 3].includes(1, 1),
        [1, 2, 3].indexOf(3, -1),
        [3, 4].slice(-1),
        [5, 6, 7].slice(1, -1),
      ],
      [...(new Set([1, 2]) as Sets).union(new Map([[3, 'c']]))],
      [
        ...(new Set([1, 2]) as Sets).difference({
          size: 1,
          has: (x: unknown) => x === 1,
          keys: () => [1].values(),
        }),
      ],
      (new Set([1]) as Sets).isSubsetOf(new Map([[1, 2]])),
      ['abcabc'.lastIndexOf('c', -5), 'abcabc'.indexOf('', 99), 'abc'.lastIndexOf('')],
      ['a-b-c'.split('-', 2), 'abc'.split(undefined as unknown as string), 'abc'.split('')],
      'aXbX'.replace('X', "[$&$`$'$$]"),
      'aXbX'.replaceAll('X', '$$'),
      'a, b'.replaceAll(', ', (m, at) => `${m.length}${at}`),
      'x'.repeat(20).replaceAll('x'.repeat(17), '<$&>'),
      'x'.repeat(40).split('x'.repeat(17)),
      `${'ab'.repeat(20)}c`.indexOf(`${'ab'.repeat(9)}c`),
      `c${'ab'.repeat(20)}`.lastIndexOf('ab'.repeat(12), 9),
      [5, 1, 10].toSorted(),
      [1, 2, 3, 4].splice(-2, 1),
      [1, 2, 3].toSpliced(1, 1, 9, 9),
    ]
  },
  'keeps a text that looks like code': () => {
    // 5n is no number here.
    const size = '5n and 0x1Fn'
    return [size, `${size} 7n`, /\b5n/.test(size), 'it is 5n'.replace(/(\d)n/, '$1')]
  },
}

const script = (work: (answer: string) => unknown) =>
  `const answer = await functions.read({})\nreturn (${work.toString()})(answer)`

/** The job of an ordinary script that has received its answer. */
export const ordinaryJob = (work: (answer: string) => unknown) =>
  job(script(work), {
    calls: [{ name: 'read', input: {} }],
    answers: [{ call: 0, at: START, ok: true, value: ANSWER }],
    limits: DEFAULT_SCRIPT_LIMITS,
  })

export const ordinaryCases: readonly EngineCase[] = Object.entries(ORDINARY).map(
  ([name, work]) => ({
    name: `an ordinary script ${name}`,
    run: async (engine) => {
      const step = await engine(ordinaryJob(work))
      if (step.type !== 'done') {
        throw new Error(step.type === 'failed' ? step.message : 'it waits')
      }
      equal(step.value, work(ANSWER))
    },
  }),
)
