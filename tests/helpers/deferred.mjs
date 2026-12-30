// 兼容 Node 18+ 的 Deferred 工具（替代 Node 22+ 才提供的 Promise.withResolvers）。
export function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
