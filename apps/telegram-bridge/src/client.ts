import { Api, TelegramClient } from 'teleproto'
import { describeError } from './http-error.ts'
import { channelChatId } from './sync/convert.ts'

/**
 * How long Telegram gets to answer a difference. Above teleproto's own waits
 * inside one request: a flood wait up to `floodSleepThreshold` (60 s) and a
 * reconnect (~50 s).
 */
const DIFFERENCE_DEADLINE_MS = 2 * 60_000
/** "Nothing new" this many times from one pts, asked because of a gap, before we look for ourselves. */
const EMPTY_ANSWERS = 3

export interface ChannelStall {
  chatId: string
  /** Where the channel was stuck. */
  from: number
  /** Where Telegram says it stands, and where teleproto carries on from. */
  to: number
}

/**
 * teleproto's client, unable to leave a channel stuck.
 *
 * When a channel's updates skip a pts, teleproto holds what comes after and asks
 * for the difference. Two things then keep the channel silent, with the account
 * connected and nothing logged:
 *
 * - **No answer.** teleproto waits with no deadline (sanyok12345/teleproto#63;
 *   #46 for the common difference, which stops the whole account's private
 *   chats). Here the request fails after DIFFERENCE_DEADLINE_MS, and teleproto
 *   retries a failed one by itself.
 * - **"Nothing new", from a pts Telegram is past.** teleproto stays at that pts, so
 *   the next update is a gap again. After EMPTY_ANSWERS of those we ask where the
 *   channel stands, tell teleproto to carry on from there, and tell the syncer
 *   (`onChannelStall`), which fetches what was jumped over.
 *
 * It also tells the syncer which channels Telegram gave up on. A common
 * difference can answer `updateChannelTooLong` for a channel: Telegram has more
 * for it than it will list. Up to 1.229.0 teleproto dispatched that update;
 * since 1.229.1 it keeps it and fetches the channel itself — from the channel's
 * *current* pts when it saw no update for it in this process, so what was missed
 * (edits and deletions above all) is dropped without a word. We hold a pts for
 * every tracked channel (`chats.channel_pts`), so the notice is read here, off
 * the answer, and the syncer's own catch-up fetches from there.
 *
 * Rests on teleproto fetching differences through `client.invoke`;
 * `pnpm test:telegram-stalled` and `pnpm test:telegram-updates` run the real
 * client and fail if a bump changes that.
 */
export class BridgeClient extends TelegramClient {
  /** Called before teleproto moves on, so updates after the jump find the channel marked. Must not throw. */
  onChannelStall: ((stall: ChannelStall) => void) | undefined
  /** Called before teleproto acts on the difference that carried the notice. */
  onChannelTooLong: ((update: Api.UpdateChannelTooLong) => void) | undefined
  differenceDeadlineMs = DIFFERENCE_DEADLINE_MS
  private readonly emptyAnswers = new Map<string, { pts: number, count: number }>()

  override async invoke<R extends Api.AnyRequest>(request: R, dcId?: number, options?: Api.ApiCallOptions): Promise<R['__response']> {
    if (request instanceof Api.updates.GetChannelDifference) {
      return await this.unstick(request, await this.channelDifference(request)) as R['__response']
    }
    if (request instanceof Api.updates.GetDifference) {
      const answer = await this.bounded(request)
      this.reportTooLong(answer)
      return answer as R['__response']
    }
    return await super.invoke(request, dcId, options)
  }

  /** A channel's difference for our own catch-up: bounded, and answered as Telegram answered it. */
  async channelDifference(request: Api.updates.GetChannelDifference): Promise<Api.updates.TypeChannelDifference> {
    return await this.bounded(request)
  }

  private reportTooLong(answer: Api.updates.TypeDifference): void {
    if (!(answer instanceof Api.updates.Difference || answer instanceof Api.updates.DifferenceSlice)) return
    for (const update of answer.otherUpdates) {
      if (update instanceof Api.UpdateChannelTooLong) this.onChannelTooLong?.(update)
    }
  }

  private async bounded<R extends Api.AnyRequest>(request: R): Promise<R['__response']> {
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`no answer to ${request.className} within ${Math.round(this.differenceDeadlineMs / 1000)}s`)),
        this.differenceDeadlineMs,
      )
      timer.unref()
    })
    try {
      return await Promise.race([super.invoke(request), deadline])
    }
    finally {
      clearTimeout(timer)
    }
  }

  private async unstick(
    request: Api.updates.GetChannelDifference,
    answer: Api.updates.TypeChannelDifference,
  ): Promise<Api.updates.TypeChannelDifference> {
    const channel = request.channel
    // Without `force` it is a routine poll, where nothing new is the usual answer.
    if (!request.force || !(channel instanceof Api.InputChannel)) return answer
    const chatId = channelChatId(channel.channelId)
    if (!(answer instanceof Api.updates.ChannelDifferenceEmpty) || answer.pts > request.pts) {
      this.emptyAnswers.delete(chatId)
      return answer
    }
    const before = this.emptyAnswers.get(chatId)
    const count = before?.pts === request.pts ? before.count + 1 : 1
    this.emptyAnswers.set(chatId, { pts: request.pts, count })
    if (count < EMPTY_ANSWERS) return answer

    let current: number | undefined
    try {
      current = await this.channelPts(channel)
    }
    catch (error) {
      // Still counted, so the next empty answer looks again.
      console.warn(`[sync] could not read where ${chatId} stands: ${describeError(error)}`)
      return answer
    }
    this.emptyAnswers.delete(chatId)
    if (current === undefined || current <= request.pts) return answer
    this.onChannelStall?.({ chatId, from: request.pts, to: current })
    return new Api.updates.ChannelDifferenceEmpty({ final: true, pts: current, timeout: answer.timeout })
  }

  private async channelPts(channel: Api.InputChannel): Promise<number | undefined> {
    const peer = new Api.InputPeerChannel({ channelId: channel.channelId, accessHash: channel.accessHash })
    const { dialogs } = await this.bounded(new Api.messages.GetPeerDialogs({ peers: [peer] }))
    const [dialog] = dialogs
    return dialog instanceof Api.Dialog ? dialog.pts : undefined
  }
}
