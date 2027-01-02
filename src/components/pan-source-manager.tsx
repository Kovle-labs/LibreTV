'use client';

import { useEffect, useRef, useState } from 'react';
import { api } from '@/lib/client-api';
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
 * - 夸克网盘 Cookie 仅保存在本机浏览器 localStorage，按次经 X-Pan-Cookie 请求头透传，不落服务器；
 * - 配置 PanSou 等网盘聚合搜索接口，与现有 CMS 点播源并行搜索；
 * - 明确提示零服务器带宽架构（4K 流不经云服务器转发）。
 */
export function PanSourceManager() {
  const store = useAppStore();
  const { toast } = useToast();

  const quarkAccount = store.panAccounts.quark;
  const quarkShared = store.panSharedStatus.quark;
  const [cookie, setCookie] = useState(quarkAccount?.cookie || '');
  const [cookieScope, setCookieScope] = useState<'personal' | 'shared'>('personal');
  const [showCookie, setShowCookie] = useState(false);
  const [maxTempFiles, setMaxTempFiles] = useState(String(quarkAccount?.maxTempFiles ?? 10));
  const [verifying, setVerifying] = useState(false);
  const [savingShared, setSavingShared] = useState(false);
  const [verifyInfo, setVerifyInfo] = useState<PanVerifyResult | null>(null);

  // 夸克 App 扫码登录状态
  const [qrLoading, setQrLoading] = useState(false);
  const [qrToken, setQrToken] = useState('');
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [qrStatus, setQrStatus] = useState<'idle' | 'waiting' | 'scanned' | 'expired'>('idle');
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pollInFlightRef = useRef(false);
  const pollGenRef = useRef(0);
  const cookieScopeRef = useRef(cookieScope);
  const maxTempFilesRef = useRef(maxTempFiles);
  cookieScopeRef.current = cookieScope;
  maxTempFilesRef.current = maxTempFiles;

  const stopQrPoll = () => {
    pollGenRef.current += 1;
    pollInFlightRef.current = false;
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  const closeQr = () => {
    stopQrPoll();
    setQrToken('');
    setQrDataUrl('');
    setQrStatus('idle');
  };

  useEffect(() => () => stopQrPoll(), []);

  const startQrLogin = async () => {
    stopQrPoll();
    const gen = pollGenRef.current;
    setQrLoading(true);
    setQrToken('');
    setQrDataUrl('');
    setQrStatus('idle');
    try {
      const started = await api.panQrStart('quark');
      if (gen !== pollGenRef.current) return;
      setQrToken(started.token);
      setQrDataUrl(started.qrDataUrl);
      setQrStatus('waiting');

      pollTimerRef.current = setInterval(async () => {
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
            const targetScope = cookieScopeRef.current;
            setQrToken('');
            setQrDataUrl('');
            setQrStatus('idle');

            if (targetScope === 'shared') {
              try {
                const sharedRes = await api.panSaveShared('quark', poll.cookie);
                store.setPanSharedStatus(sharedRes.panShared);
                toast(`扫码成功：${poll.nickname || '夸克用户'}，已设为全站共享`, 'success');
              } catch (err) {
                toast(err instanceof Error ? err.message : '保存全站共享失败', 'error');
              }
            } else {
              setCookie(poll.cookie);
              store.setPanAccount('quark', {
                cookie: poll.cookie,
                tempDirName: 'LibreTV_Temp',
                maxTempFiles: parsedMax,
              });
              toast(`扫码登录成功：${poll.nickname || '夸克用户'}，已保存为仅自己用`, 'success');
              try {
                const info = await api.panVerify('quark', poll.cookie);
                setVerifyInfo(info);
              } catch {
                /* 忽略验活展示错误 */
              }
            }
          }
        } catch {
          // 单次轮询网络抖动忽略，下个周期继续
        } finally {
          pollInFlightRef.current = false;
        }
      }, 2000);
    } catch (err) {
      toast(err instanceof Error ? err.message : '获取二维码失败', 'error');
    } finally {
      setQrLoading(false);
    }
  };

  const [sourceName, setSourceName] = useState('');
  const [sourceUrl, setSourceUrl] = useState('');

  const handleSaveQuark = async () => {
    const parsedMax = Math.max(1, Math.min(100, parseInt(maxTempFiles, 10) || 10));
    setMaxTempFiles(String(parsedMax));
    const cleaned = cookie.trim();
    if (cookieScope === 'shared') {
      if (!cleaned) {
        toast('请先填写或扫码获取夸克 Cookie 再设为全站共享', 'warning');
        return;
      }
      setSavingShared(true);
      try {
        const res = await api.panSaveShared('quark', cleaned);
        store.setPanSharedStatus(res.panShared);
        toast('已设为全站共享，所有用户登录即可观看 4K', 'success');
      } catch (err) {
        toast(err instanceof Error ? err.message : '保存全站共享失败', 'error');
      } finally {
        setSavingShared(false);
      }
      return;
    }
    store.setPanAccount('quark', {
      cookie: cleaned,
      tempDirName: 'LibreTV_Temp',
      maxTempFiles: parsedMax,
    });
    toast('已保存为仅自己用（仅存本机浏览器）', 'success');
  };

  const handleClearShared = async () => {
    setSavingShared(true);
    try {
      const res = await api.panClearShared('quark');
      store.setPanSharedStatus(res.panShared);
      toast('已取消全站共享 Cookie', 'info');
    } catch (err) {
      toast(err instanceof Error ? err.message : '取消共享失败', 'error');
    } finally {
      setSavingShared(false);
    }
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
      <div className="rounded-lg border border-line bg-surface-subtle p-3 text-xs text-muted leading-relaxed">
        <p className="font-medium text-content mb-1">零云服务器流量架构</p>
        <p>
          服务器仅负责搜盘、列目录、临时转存与换取直链；4K 视频流不经云服务器转发。Web 端支持在线 HLS
          或一键拉起本地播放器（IINA / PotPlayer / Infuse / VidHub）播真 4K 原画。
        </p>
      </div>

      {/* 夸克网盘账号配置 */}
      <section className="space-y-3">
        <SectionTitle title="夸克网盘账号（支持全站共享 / 仅自己用）" />

        {/* 全站共享状态条 */}
        <div className="rounded-md border border-line bg-surface px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2">
          {quarkShared?.configured ? (
            <>
              <div className="text-emerald-400">
                全站共享已开启：{quarkShared.nickname || '夸克共享账号'}
                {quarkShared.isVip ? '（会员）' : ''}
                <span className="text-faint ml-1.5">· 未填个人 Cookie 的用户将自动使用</span>
              </div>
              <button
                type="button"
                className="text-xs text-red-400 hover:underline shrink-0"
                disabled={savingShared}
                onClick={handleClearShared}
              >
                取消共享
              </button>
            </>
          ) : (
            <span className="text-faint">全站共享未开启（当前仅本机已填 Cookie 的用户可用）</span>
          )}
        </div>

        {/* 生效范围切换（扫码期间锁定，防止误把个人号写成全站共享） */}
        <div className="inline-flex rounded-lg border border-line p-0.5 bg-surface-subtle text-xs">
          <button
            type="button"
            disabled={Boolean(qrToken)}
            onClick={() => setCookieScope('personal')}
            className={`px-3 py-1 rounded-md transition-colors disabled:opacity-50 ${
              cookieScope === 'personal' ? 'bg-surface text-content font-medium shadow-sm' : 'text-muted hover:text-content'
            }`}
          >
            仅自己用（存本机）
          </button>
          <button
            type="button"
            disabled={Boolean(qrToken)}
            onClick={() => setCookieScope('shared')}
            className={`px-3 py-1 rounded-md transition-colors disabled:opacity-50 ${
              cookieScope === 'shared' ? 'bg-surface text-content font-medium shadow-sm' : 'text-muted hover:text-content'
            }`}
          >
            全部人共享（存服务端）
          </button>
        </div>

        <div className="space-y-3">
          {/* 主操作：扫码登录直接放在最前，大多数用户一步到位 */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="btn-primary btn-sm"
              disabled={qrLoading || savingShared}
              onClick={startQrLogin}
            >
              {qrLoading ? <Spinner size="sm" /> : cookieScope === 'shared' ? '扫码并设为全站共享' : '夸克 App 扫码登录'}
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
            <div className="rounded-lg border border-line bg-surface p-4 flex flex-col items-center gap-2.5 text-center">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={qrDataUrl}
                alt="夸克网盘扫码登录二维码"
                className="w-44 h-44 rounded-md bg-white p-1.5"
              />
              <p className="text-xs text-content font-medium">
                {qrStatus === 'waiting' && '请打开手机「夸克 App」扫一扫登录'}
                {qrStatus === 'scanned' && '已扫码，请在手机上点击「确认登录」'}
                {qrStatus === 'expired' && '二维码已过期，请点击刷新'}
              </p>
              <div className="flex items-center gap-2">
                {qrStatus === 'expired' && (
                  <button type="button" className="btn-primary btn-sm" onClick={startQrLogin}>
                    刷新二维码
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
                    disabled={savingShared}
                    onClick={handleSaveQuark}
                  >
                    {cookieScope === 'shared' ? '保存 Cookie 为全站共享' : '保存 Cookie 为仅自己用'}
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
                  <p className="text-content">Web 浏览器内直接播放（服务端代理 HLS）</p>
                  <p className="text-[11px] text-faint">
                    夸克 CDN 强校验 Cookie/CORS，开启后浏览器可直接播；小带宽云服务器可关闭以 0 流量（仅用外部播放器）
                  </p>
                </div>
                <Switch
                  checked={quarkAccount?.webProxyEnabled !== false}
                  onChange={(checked) => store.setPanAccount('quark', { webProxyEnabled: checked })}
                  label="Web 浏览器内直接播放"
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
          <p className="text-xs text-faint py-2">
            尚未配置盘搜源。添加后将在首页搜索时与点播源并行检索夸克 4K 资源。
          </p>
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
