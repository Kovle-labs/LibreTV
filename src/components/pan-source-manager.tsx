'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/client-api';
import { hasCastBridge } from '@/lib/cast-bridge';
import { copyToClipboard } from '@/lib/clipboard';
import { formatFileSize } from '@/lib/pan/driver';
import { useAppStore } from '@/lib/store';
import type { PanVerifyResult } from '@/lib/types';
import { validateSourceUrl } from '@/lib/utils';
import { Icon } from './icon';
import { SectionTitle, Switch } from './settings-shared';
import { Spinner } from './states';
import { useToast } from './toast';

/**
 * 网盘 4K 源管理面板：
 * - 夸克网盘 Cookie 仅保存在本机浏览器 localStorage（每人独立使用，不共享给他人），按次经 X-Pan-Cookie 请求头透传；
 * - 配置 PanSou 等网盘聚合搜索接口，与现有 CMS 点播源并行搜索；
 * - 个人账号投屏走手机局域网直连夸克 CDN（0 云流量），外播同样直连。
 */
export function PanSourceManager() {
  const store = useAppStore();
  const { toast } = useToast();

  const quarkAccount = store.panAccounts.quark;
  const [cookie, setCookie] = useState(quarkAccount?.cookie || '');
  const [showCookie, setShowCookie] = useState(false);
  const [maxTempFiles, setMaxTempFiles] = useState(String(quarkAccount?.maxTempFiles ?? 10));
  const [verifying, setVerifying] = useState(false);
  const [verifyInfo, setVerifyInfo] = useState<PanVerifyResult | null>(null);

  // 夸克 App 快捷/扫码登录状态
  const [qrLoading, setQrLoading] = useState(false);
  const [qrToken, setQrToken] = useState('');
  const [qrUrl, setQrUrl] = useState('');
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [qrStatus, setQrStatus] = useState<'idle' | 'waiting' | 'scanned' | 'expired'>('idle');
  const [inNativeApp, setInNativeApp] = useState(false);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pollInFlightRef = useRef(false);
  const pollGenRef = useRef(0);
  const pollCleanupRef = useRef<(() => void) | null>(null);
  const maxTempFilesRef = useRef(maxTempFiles);
  maxTempFilesRef.current = maxTempFiles;

  useEffect(() => {
    setInNativeApp(hasCastBridge());
  }, []);

  const stopQrPoll = useCallback(() => {
    pollGenRef.current += 1;
    pollInFlightRef.current = false;
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (pollCleanupRef.current) {
      pollCleanupRef.current();
      pollCleanupRef.current = null;
    }
  }, []);

  const closeQr = () => {
    stopQrPoll();
    setQrToken('');
    setQrUrl('');
    setQrDataUrl('');
    setQrStatus('idle');
  };

  useEffect(() => () => stopQrPoll(), [stopQrPoll]);

  const startQrLogin = async () => {
    stopQrPoll();
    const gen = pollGenRef.current;
    setQrLoading(true);
    setQrToken('');
    setQrUrl('');
    setQrDataUrl('');
    setQrStatus('idle');
    try {
      const started = await api.panQrStart('quark');
      if (gen !== pollGenRef.current) return;
      setQrToken(started.token);
      setQrUrl(started.qrUrl);
      setQrDataUrl(started.qrDataUrl);
      setQrStatus('waiting');

      const runPoll = async () => {
        if (pollInFlightRef.current || gen !== pollGenRef.current) return;
        pollInFlightRef.current = true;
        try {
          const poll = await api.panQrPoll(started.token, 'quark');
          if (gen !== pollGenRef.current) return;
          if (poll.status === 'waiting') {
            setQrStatus('waiting');
          } else if (poll.status === 'scanned') {
            setQrStatus('scanned');
          } else if (poll.status === 'expired') {
            stopQrPoll();
            setQrStatus('expired');
          } else if (poll.status === 'confirmed') {
            stopQrPoll();
            const parsedMax = Math.max(1, Math.min(100, parseInt(maxTempFilesRef.current, 10) || 10));
            setQrToken('');
            setQrUrl('');
            setQrDataUrl('');
            setQrStatus('idle');
            setCookie(poll.cookie);
            store.setPanAccount('quark', {
              cookie: poll.cookie,
              tempDirName: 'LibreTV_Temp',
              maxTempFiles: parsedMax,
            });
            toast(`登录成功：${poll.nickname || '夸克用户'}`, 'success');
            try {
              const info = await api.panVerify('quark', poll.cookie);
              setVerifyInfo(info);
            } catch {
              /* 忽略验活展示错误 */
            }
          }
        } catch {
          // 单次轮询网络抖动忽略，下个周期继续
        } finally {
          pollInFlightRef.current = false;
        }
      };

      pollTimerRef.current = setInterval(() => {
        void runPoll();
      }, 2000);

      // 手机跳转夸克 App 确认授权后切回本页时立刻轮询，无需干等下一个周期
      const onResume = () => {
        if (document.visibilityState === 'visible') {
          void runPoll();
        }
      };
      const onFocus = () => {
        void runPoll();
      };
      document.addEventListener('visibilitychange', onResume);
      window.addEventListener('focus', onFocus);
      pollCleanupRef.current = () => {
        document.removeEventListener('visibilitychange', onResume);
        window.removeEventListener('focus', onFocus);
      };
    } catch (err) {
      toast(err instanceof Error ? err.message : '获取登录凭证失败', 'error');
    } finally {
      setQrLoading(false);
    }
  };

  const handleSaveQrImage = () => {
    if (!qrDataUrl) return;
    const a = document.createElement('a');
    a.href = qrDataUrl;
    a.download = 'quark-login-qr.png';
    a.click();
    toast('已保存二维码，打开夸克「扫一扫 → 相册」即可登录', 'info');
  };

  const handleCopyAuthUrl = async () => {
    if (!qrUrl) return;
    const ok = await copyToClipboard(qrUrl);
    toast(
      ok ? '已复制授权链接，粘贴到夸克 App 搜索框打开即可确认登录' : '复制失败',
      ok ? 'success' : 'error'
    );
  };

  const [sourceName, setSourceName] = useState('');
  const [sourceUrl, setSourceUrl] = useState('');

  const handleSaveQuark = () => {
    const parsedMax = Math.max(1, Math.min(100, parseInt(maxTempFiles, 10) || 10));
    setMaxTempFiles(String(parsedMax));
    const cleaned = cookie.trim();
    store.setPanAccount('quark', {
      cookie: cleaned,
      tempDirName: 'LibreTV_Temp',
      maxTempFiles: parsedMax,
    });
    toast(cleaned ? '已保存个人夸克账号（仅存本机）' : '已清除个人夸克账号', 'success');
  };

  const handleClearPersonal = () => {
    setCookie('');
    setVerifyInfo(null);
    store.setPanAccount('quark', { cookie: '' });
    toast('已退出本机夸克账号', 'info');
  };

  const handleVerifyQuark = async () => {
    const cleaned = cookie.trim();
    if (!cleaned) {
      toast('请先填写夸克网盘 Cookie', 'warning');
      return;
    }
    setVerifying(true);
    setVerifyInfo(null);
    try {
      const res = await api.panVerify('quark', cleaned);
      setVerifyInfo(res);
      if (res.ok) {
        const parsedMax = Math.max(1, Math.min(100, parseInt(maxTempFiles, 10) || 10));
        store.setPanAccount('quark', {
          cookie: cleaned,
          tempDirName: 'LibreTV_Temp',
          maxTempFiles: parsedMax,
        });
        toast(`验证通过：${res.nickname || '夸克用户'}`, 'success');
      } else {
        toast(res.error || '验证失败', 'error');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '验证失败';
      setVerifyInfo({ ok: false, error: msg });
      toast(msg, 'error');
    } finally {
      setVerifying(false);
    }
  };

  const handleAddSearchSource = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanedUrl = sourceUrl.trim().replace(/\/+$/, '');
    if (!validateSourceUrl(cleanedUrl)) {
      toast('请输入有效的 http(s) 盘搜接口地址', 'warning');
      return;
    }
    store.addPanSearchSource(sourceName.trim() || '盘搜源', cleanedUrl);
    setSourceName('');
    setSourceUrl('');
    toast('已添加网盘搜索源', 'success');
  };

  return (
    <div className="space-y-6">
      {/* 夸克网盘个人账号配置 */}
      <section className="space-y-3">
        <SectionTitle title="夸克网盘账号（仅本机个人使用）" />

        {/* 本机账号状态条 */}
        <div className="rounded-md border border-line bg-surface px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2">
          {quarkAccount?.cookie ? (
            <>
              <span className="text-emerald-600 dark:text-emerald-400">
                已配置个人夸克账号（仅存本机，不与他人共享）
              </span>
              <button
                type="button"
                className="text-xs text-red-400 hover:underline shrink-0"
                onClick={handleClearPersonal}
              >
                退出账号
              </button>
            </>
          ) : (
            <span className="text-faint">未登录：请扫码或填写个人夸克账号（仅自己可用，投屏直连不绕服务器）</span>
          )}
        </div>

        <div className="space-y-3">
          {/* 主操作：手机端一键跳转夸克授权，桌面端直接扫码 */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="btn-primary btn-sm"
              disabled={qrLoading}
              onClick={startQrLogin}
            >
              {qrLoading ? <Spinner size="sm" /> : '夸克 App 快捷登录'}
            </button>
            <button
              type="button"
              className="btn-ghost btn-sm"
              disabled={verifying}
              onClick={handleVerifyQuark}
            >
              {verifying ? <Spinner size="sm" /> : '验证账号状态'}
            </button>
          </div>

          {qrDataUrl && qrToken && (
            <div className="rounded-lg border border-line bg-surface p-4 flex flex-col items-center gap-3 text-center">
              {/* 手机端免扫码快捷入口：直接拉起夸克 App 确认页，切回本页自动完成登录 */}
              {qrUrl && qrStatus !== 'expired' && (
                <div className="w-full max-w-xs space-y-2">
                  <a
                    href={qrUrl}
                    target={inNativeApp ? undefined : '_blank'}
                    rel={inNativeApp ? undefined : 'noopener noreferrer'}
                    className="btn-primary btn-sm w-full justify-center py-2"
                  >
                    跳转夸克 App 确认登录
                  </a>
                  <div className="flex items-center justify-center gap-2">
                    <button
                      type="button"
                      className="btn-ghost btn-sm flex-1 text-xs"
                      onClick={() => { void handleCopyAuthUrl(); }}
                    >
                      复制授权链接
                    </button>
                    <button
                      type="button"
                      className="btn-ghost btn-sm flex-1 text-xs"
                      onClick={handleSaveQrImage}
                    >
                      保存二维码
                    </button>
                  </div>
                </div>
              )}

              {/* 桌面端或双设备直接扫码 */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={qrDataUrl}
                alt="夸克网盘扫码登录二维码"
                className="w-40 h-40 rounded-md bg-white p-1.5"
              />
              <p className="text-xs text-content font-medium">
                {qrStatus === 'waiting' && '手机点上方按钮跳转夸克确认，或用另一台设备扫码'}
                {qrStatus === 'scanned' && '已识别，请在夸克 App 中点击「确认登录」'}
                {qrStatus === 'expired' && '登录凭证已过期，请点击刷新'}
              </p>
              <div className="flex items-center gap-2">
                {qrStatus === 'expired' && (
                  <button type="button" className="btn-primary btn-sm" onClick={startQrLogin}>
                    刷新登录
                  </button>
                )}
                <button type="button" className="btn-ghost btn-sm" onClick={closeQr}>
                  取消
                </button>
              </div>
            </div>
          )}

          {verifyInfo && (
            <div
              className={`rounded-md px-3 py-2 text-xs ${
                verifyInfo.ok
                  ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20'
                  : 'bg-red-500/10 text-red-400 border border-red-500/20'
              }`}
            >
              {verifyInfo.ok ? (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span>账号：{verifyInfo.nickname}</span>
                  <span>{verifyInfo.isVip ? '会员（可享 4K 高速）' : '普通账号（4K 可能限速）'}</span>
                  {verifyInfo.freeBytes !== undefined && (
                    <span>剩余空间：{formatFileSize(verifyInfo.freeBytes)}</span>
                  )}
                </div>
              ) : (
                <span>验证失败：{verifyInfo.error}</span>
              )}
            </div>
          )}

          {/* 高级设置折叠：手填 Cookie、临时目录上限、服务端代理开关 */}
          <details className="rounded-lg border border-line bg-chip/40 p-3 text-xs">
            <summary className="cursor-pointer select-none font-medium text-muted hover:text-content">
              高级设置（手填 Cookie · 临时目录 · 播放代理）
            </summary>
            <div className="mt-3 space-y-3">
              <div className="space-y-1.5">
                <div className="relative">
                  <input
                    type={showCookie ? 'text' : 'password'}
                    value={cookie}
                    onChange={(e) => setCookie(e.target.value)}
                    placeholder="从 pan.quark.cn 浏览器请求头复制 Cookie"
                    className="input pr-16 font-mono text-xs"
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <button
                    type="button"
                    onClick={() => setShowCookie((v) => !v)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-muted hover:text-content px-1.5 py-0.5"
                  >
                    {showCookie ? '隐藏' : '显示'}
                  </button>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    onClick={handleSaveQuark}
                  >
                    保存个人 Cookie
                  </button>
                </div>
              </div>

              <div className="flex items-center justify-between gap-3">
                <label className="text-xs text-muted flex items-center gap-2">
                  <span>临时目录保留上限（LibreTV_Temp）</span>
                  <input
                    type="number"
                    min={1}
                    max={100}
                    value={maxTempFiles}
                    onChange={(e) => setMaxTempFiles(e.target.value)}
                    className="input w-16 py-1 text-center text-xs"
                  />
                  <span>个文件</span>
                </label>
              </div>

              <div className="flex items-center justify-between gap-3 pt-1 border-t border-line/60">
                <div className="text-xs">
                  <p className="text-content">网页内直接播放</p>
                  <p className="text-[11px] text-faint">关闭后仅使用外部播放器打开</p>
                </div>
                <Switch
                  checked={quarkAccount?.webProxyEnabled !== false}
                  onChange={(checked) => store.setPanAccount('quark', { webProxyEnabled: checked })}
                  label="网页内直接播放"
                />
              </div>
            </div>
          </details>
        </div>
      </section>

      {/* 网盘搜索源（PanSou 等） */}
      <section className="space-y-3">
        <SectionTitle title="网盘搜索源（PanSou API）" />
        <form onSubmit={handleAddSearchSource} className="space-y-2">
          <div className="grid grid-cols-1 sm:grid-cols-[120px_1fr] gap-2">
            <input
              type="text"
              value={sourceName}
              onChange={(e) => setSourceName(e.target.value)}
              placeholder="名称（如 PanSou）"
              className="input text-xs"
            />
            <input
              type="url"
              value={sourceUrl}
              onChange={(e) => setSourceUrl(e.target.value)}
              placeholder="https://your-pansou.example.com/api/search"
              className="input text-xs font-mono"
            />
          </div>
          <button type="submit" className="btn-ghost btn-sm">
            添加盘搜源
          </button>
        </form>

        {store.panSearchSources.length === 0 ? (
          <p className="text-xs text-faint py-2">尚未配置盘搜源</p>
        ) : (
          <ul className="divide-y divide-line rounded-lg border border-line overflow-hidden">
            {store.panSearchSources.map((src) => (
              <li key={src.key} className="flex items-center justify-between gap-2 px-3 py-2.5 bg-surface">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-content truncate">{src.name}</p>
                  <p className="text-[11px] text-faint font-mono truncate">{src.url}</p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Switch
                    checked={src.enabled}
                    onChange={() => store.togglePanSearchSource(src.key)}
                    label={`启用 ${src.name}`}
                  />
                  <button
                    type="button"
                    className="p-1 text-faint hover:text-red-400 transition-colors"
                    onClick={() => store.removePanSearchSource(src.key)}
                    aria-label={`删除 ${src.name}`}
                  >
                    <Icon name="trash" className="w-4 h-4" />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
