
import { AsyncLocalStorage } from 'node:async_hooks'
import { request as post } from 'node:http'

function ask(url, token, input, signal) {
    // fetch has response-header/body deadlines in Node. Use an explicitly
    // cancellable local request with no inactivity timer instead.
    return new Promise((resolve, reject) => {
        const data = JSON.stringify(input)
        const call = post(url, {
            method: 'POST', timeout: 0, signal,
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), Authorization: 'Bearer ' + token },
        }, response => {
            if (response.statusCode !== 200) {
                response.resume()
                reject(new Error('Berry Bot could not deliver this interactive question'))
                return
            }
            response.once('error', reject)
            response.setEncoding('utf8')
            let result = ''
            response.on('data', chunk => { result += chunk })
            response.once('end', () => {
                try { resolve(JSON.parse(result)) } catch (error) { reject(error) }
            })
        })
        call.once('error', reject)
        call.end(data)
    })
}

export const name = 'berry-user-questions'
export const inject = ['userQuestions', 'tools']
export function apply(ctx) {
    const callContext = new AsyncLocalStorage()
    // Wrap only identity propagation, not the stock tool's schema, signal,
    // execution, or result. Overlapping questions retain their own call IDs.
    ctx.on('tools/execute', (execution, next) => callContext.run(
        execution.name === 'ask_user_question' && execution.agent
            ? { id: execution.callId, agent: execution.agent }
            : undefined,
        next,
    ))
    const url = process.env.BERRY_DSH_QUESTIONS_URL
    const token = process.env.BERRY_DSH_QUESTIONS_TOKEN
    delete process.env.BERRY_DSH_QUESTIONS_TOKEN
    delete process.env.BERRY_DSH_QUESTIONS_URL
    if (!url || !token) throw new Error('Missing Berry Bot question bridge configuration')
    ctx.on('user-questions/request', async (request, next) => {
        // This adapter owns ordinary interactive questions, not native plan
        // reviews, permission decisions, or another provider's timed waits.
        if (!request.agent || request.wait?.timed || request.questions.some(q => q.intent)) return next()
        const { questions } = request
        const call = callContext.getStore()
        const toolCallId = call?.agent === request.agent ? call.id : undefined
        const outcome = await ask(url, token, { sessionId: request.agent.id, questions, toolCallId }, request.signal)
        if (outcome.status === 'answered') return { answers: outcome.answers }
        if (outcome.status === 'denied') return { answers: questions.map(q => ({ id: q.id, selected: [] })) }
        // Cancellation is not a human answer. A real Stop also aborts the
        // stock tool through the DSH execution signal.
        request.signal?.throwIfAborted()
        throw new Error('Berry Bot cancelled the interactive question')
    })
}
