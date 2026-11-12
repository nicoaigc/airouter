/**
 * 插件凭据槽位的异步调用上下文（D-37）。
 *
 * ── 这个文件解决的是一个"看不见的串号"──
 * 插件工厂拿到的 `client.auth.set(provider, auth)` 是**进程级共享**的：
 * 它在 `buildApp` 里注入一次，之后所有账号的登录回调、续期都调同一个函数，
 * 而这个函数的参数里**没有账号信息**。多账号时若不处理，
 * 给账号 B 登录会把它回写的 token 落到 `default`，把账号 A 挤下线 ——
 * 而会话本身随后会按正确槽位再写一份，界面看起来完全正常，
 * 直到 A 的下一次请求才发现 token 换了。
 *
 * 用 AsyncLocalStorage 而不是"当前会话"全局变量：登录是并发的，
 * 全局变量会让两个同时进行的登录互相覆盖；ALS 的上下文沿
 * async/await 延续，`auto` 型 OAuth 的后台回调也落在同一个槽位里。
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** 取值前必须由调用方 `run(slot, ...)` 包住；没包时由调用方回落到 default */
export const pluginSlotContext = new AsyncLocalStorage<string>();
