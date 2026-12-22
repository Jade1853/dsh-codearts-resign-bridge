window.__ModuleLoader__.load({
  id: 'dsh-codearts-resign-bridge',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const STATUS_URL = '/api/codearts-resign-bridge/status';
    const POLL_MS = 15000;

    const zh = {
      expiredHint: '码道登录已过期，请到 设置 → CodeArts 重新登录',
      errorHint: '码道凭据同步失败：{message}',
      fallbackError: '未知错误',
    };
    const en = {
      expiredHint: 'Your CodeArts sign-in has expired. Sign in again in Settings → CodeArts.',
      errorHint: 'CodeArts credential sync failed: {message}',
      fallbackError: 'unknown error',
    };

    function fallbackT(key, params) {
      let text = zh[key] || key;
      if (params) {
        for (const name of Object.keys(params)) text = text.replace('{' + name + '}', String(params[name]));
      }
      return text;
    }

    /** 轮询宿主状态接口；只在出错或过期时才需要有界面。 */
    function useResignStatus() {
      const [info, setInfo] = React.useState(null);
      React.useEffect(() => {
        let alive = true;
        let timer = null;
        const load = () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
          fetch(STATUS_URL, { headers: { accept: 'application/json' }, cache: 'no-store' })
            .then((res) => (res.ok ? res.json() : null))
            .then((data) => {
              if (alive && data && typeof data.state === 'string') setInfo(data);
            })
            .catch(() => { /* 宿主不可达或路由未挂：保持上一次状态 */ });
        };
        load();
        timer = window.setInterval(load, POLL_MS);
        window.addEventListener('focus', load);
        document.addEventListener('visibilitychange', load);
        return () => {
          alive = false;
          window.clearInterval(timer);
          window.removeEventListener('focus', load);
          document.removeEventListener('visibilitychange', load);
        };
      }, []);
      return info;
    }

    function ResignNotice(props) {
      const t = typeof props.t === 'function' ? props.t : fallbackT;
      const info = useResignStatus();
      if (!info) return null;
      if (info.state !== 'expired' && info.state !== 'error') return null;
      const color = info.state === 'error'
        ? 'var(--dsw-alias-state-error-primary)'
        : 'var(--dsw-alias-state-warn-primary)';
      const text = info.state === 'expired'
        ? t('expiredHint')
        : t('errorHint', { message: info.message || t('fallbackError') });
      return h('div', {
        role: 'status',
        'aria-live': 'polite',
        'data-codearts-resign-notice': info.state,
        title: text,
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: '6px',
          minWidth: 0,
          maxWidth: '100%',
          padding: '2px 4px',
          fontSize: '12px',
          lineHeight: '18px',
          color,
        },
      },
        h('span', {
          'aria-hidden': true,
          style: { flex: 'none', width: '6px', height: '6px', borderRadius: '50%', background: color },
        }),
        h('span', {
          style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
        }, text));
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const namespace = 'plugins.codearts-resign-bridge';
        ctx.effect(() => ctx.locale.register(namespace, { zh, en }), 'codearts-resign-bridge: copy');
        const t = ctx.locale.bind(namespace);
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'codearts-resign-status',
          order: 40,
          locale: namespace,
          inject: () => ({ t, zone: 'dock' }),
        }, ResignNotice));
      },
    };
  },
});
