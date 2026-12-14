// src/heartbeat.mjs —— 保活心跳（默认开，可用插件选项关）
//
// accessToken 15 分钟过期。只靠聊天触发刷新，隔一阵不用就会掉登录，所以默认每 10 分钟主动刷一次。
//   · 间隔 10 分钟（refresh 端点有自己的限流，10 分钟足够安全）
//   · 每次刷新后把轮换的 refresh_token 写回，否则下一次就用旧的（直接掉号）
//   · token 源是磁盘缓存的最新值，不是登录时的旧值 —— 拿旧值刷会被判 reuse、整族吊销
//   · 凭据真死了就停（由调用方的 onError 决定），网络抖动/限流则保留 token 继续
//   · 定时器 unref()，不会吊住进程退出

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * @param {{intervalMs?:number, beat:() => Promise<void>, onError?:(e:Error)=>void, immediate?:boolean}} o
 * @returns {{stop:()=>void, tick:()=>Promise<void>, running:boolean}}
 */
export function startHeartbeat({ intervalMs = 10 * 60_000, beat, onError, immediate = false } = {}) {
  let stopped = false
  let timer = null

  const tick = async () => {
    if (stopped) return
    try {
      await beat()
    } catch (e) {
      try {
        onError?.(e)
      } catch {}
    }
  }

  timer = setInterval(tick, intervalMs)
  // 不要因为一个定时器就不让进程退出
  timer.unref?.()

  if (immediate) {
    // 错开首拍，避免和「刚登录那次 refresh」撞在同一个窗口
    setTimeout(tick, 5_000)?.unref?.()
  }

  return {
    get running() {
      return !stopped
    },
    tick,
    stop() {
      stopped = true
      if (timer) clearInterval(timer)
      timer = null
    },
  }
}

export { sleep }
