/** DSH 0.3 的 Token 为每个浏览器登录分配独立 Peer；API 所有者没有浏览器登录绑定。 */
export function isBrowserOwner(connection, peer) {
  try {
    if (peer?.principal?.kind !== 'owner' || peer.signal?.aborted) return false;
    // 只保留宿主已认证的进程内 Peer。不得按 id、请求头或 owner 身份猜测浏览器权限。
    if (peer === connection?.browserPeer) return true;
    if (peer.signal?.aborted !== false) return false;
    const device = peer.ctx.get('deviceHub')?.lookup(peer);
    return !!device?.id && ['phone', 'desktop', 'browser', 'unknown'].includes(device.kind);
  } catch {
    return false;
  }
}

/** 精确 Fetch 路由只收到 Request；仅接受 Connection 核验后仍绑定到同一登录的 Peer。 */
export function admittedBrowserOwner(connection, request) {
  try {
    const result = connection.admit(request);
    return result?.rejection === undefined && isBrowserOwner(connection, result?.peer);
  } catch {
    return false;
  }
}
