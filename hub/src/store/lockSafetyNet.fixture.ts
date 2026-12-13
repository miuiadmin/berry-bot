// Not a test: the hub's last line of defence in a process of its own, since what it does is keep that process or end it.
//   bun lockSafetyNet.fixture.ts <scenario>
// One line at the end when the process went on: RESULT {"scenario","how","lines","told"}. Nothing when it ended.
import { installLockSafetyNet } from './lockSafetyNet'

const busy = (code = 'SQLITE_BUSY'): Error => Object.assign(new Error('database is locked'), { code })
const scenario = process.argv[2]
const lines: string[] = []
const told: string[] = []
const install = (more: Parameters<typeof installLockSafetyNet>[1] = {}) => installLockSafetyNet(
    { noteEscape: (error: unknown) => { told.push(String((error as { code?: unknown })?.code)) } },
    { log: (line) => { lines.push(line); console.log(`LINE ${line}`) }, ...more },
)
const wentOn = (how: string): void => {
    console.log(`RESULT ${JSON.stringify({ scenario, how, lines: lines.length, told })}`)
    process.exit(0)
}
const sleep = (ms: number): ReturnType<typeof setTimeout> => setTimeout(() => wentOn(how('wrongly')), ms)
const how = (word: string) => `${word}`

switch (scenario) {
    case 'lock-in-timer': {
        install()
        let n = 0
        const timer = setInterval(() => {
            n += 1
            if (n <= 3) throw busy(n === 2 ? 'SQLITE_BUSY_SNAPSHOT' : 'SQLITE_BUSY')
            clearInterval(timer)
            wentOn('after three lock errors in timers')
        }, 20)
        sleep(2_000)
        break
    }
    case 'lock-rejection': {
        install()
        void Promise.reject(busy('SQLITE_LOCKED'))
        sleep(300)
        break
    }
    case 'other-in-timer': {
        install({ report: (error) => console.log(`REPORTED ${String(error)}`) })
        setTimeout(() => { throw new TypeError('a bug') }, 20)
        sleep(400)
        break
    }
    case 'too-many': {
        install()
        setInterval(() => { throw busy() }, 5)
        sleep(3_000)
        break
    }
    case 'net-removed': {
        const remove = install()
        remove()
        setTimeout(() => { throw busy() }, 20)
        sleep(400)
        break
    }
    default:
        process.exit(3)
}
