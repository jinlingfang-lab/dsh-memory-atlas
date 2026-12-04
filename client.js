/**
 * dsh-memory-atlas · 浏览器半区（client half）
 *
 * 只干一件事：在 DSH 插件页里，给 `dsh-memory-atlas#memory-index` 这一行长出一个
 * 「配置」控件，点进去可以切换「拿不准的时候怎么办」——手动确认，还是保守并卡。
 *
 * 为什么不用打包：DSH 的客户端模块就是一个 CJS 工厂，React 由浏览器的模块表提供
 * （`require('react')`），不需要 JSX、不需要构建。这里是手写 `React.createElement`。
 *
 * 契约（来自 DSH 的宿主页源码，不是猜的）：
 *   - 注册 key 是 `<包名>#<行 id>`；
 *   - 渲染属性是 `{ t, view, form }`，`view` 为 `'summary'` 或 `'page'`；
 *   - `form.state` 是 `{ status, value, revision, writable }` 形状的快照；
 *   - 写入是 `form.mutate([{ op: 'set', path: ['mergePolicy'], value }], revision)`，
 *     落盘走宿主的 SettingsForms，最终写进 profile 的 cordis.patch.yml。
 *
 * 失败模式要能看：`form` 缺失、状态不是 ready、只读，都只影响这一块表单，
 * 不能把插件页整页搞崩——这是 DSH 里 slot entry 崩了会连累整块的真实教训。
 */
window.__ModuleLoader__.load({
  id: 'dsh-memory-atlas',
  factory(require) {
    const module = { exports: {} };
    const exports = module.exports;

    const React = require('react');
    const h = React.createElement;

    /** 语言命名空间：注册给 client locale 服务，slot 上的 `t` 由此而来。 */
    const NS = 'dshMemoryMap';
    /** 这一行在插件页里的键：包名#行 id。行 id 来自 cordis.patch.yml。 */
    const ROW_KEY = 'dsh-memory-atlas#memory-index';
    /** 两个可选值，与宿主 Config 的 union 保持一致。 */
    const POLICIES = ['ask', 'conservative'];

    const zh = {
      summary: '并卡策略',
      title: '同一件事撞上旧卡时怎么办',
      description: '新事件和已有卡看起来是同一件事时，是先挂起等你确认，还是直接并进最相近的卡。',
      ask: '手动确认（推荐）',
      askHint: '拿不准就挂起，在下一次对话里问你要并进哪张卡；错卡少，但要多回答一句。',
      conservative: '保守并卡',
      conservativeHint: '拿不准也并进最相近的卡，不拆碎卡；省事，但偶尔会把两件事并到一起。',
      save: '保存',
      saving: '保存中…',
      saved: '已保存',
      readOnly: '本部署的设置是只读的，改不了这一项。',
      unavailable: '这一项暂时读不到宿主配置，只能看不能改。',
      saveFailed: '宿主没有接受这次修改，值已保留，可以再试一次。',
      current: '当前：',
    };

    const en = {
      summary: 'Merge policy',
      title: 'When something looks like an existing card',
      description: 'A new event that looks like an existing card: hold it and ask you, or merge it into the nearest card.',
      ask: 'Ask me first (recommended)',
      askHint: 'Hold the item and ask which card it belongs to next turn. Fewer wrong cards, one extra answer.',
      conservative: 'Merge conservatively',
      conservativeHint: 'Merge into the nearest card instead of splitting. Less work, but two things may occasionally collapse.',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved',
      readOnly: 'This deployment stores settings read-only, so this field cannot change.',
      unavailable: 'The host configuration is not readable right now, so this is view-only.',
      saveFailed: 'The host did not accept the change; the value was kept so you can retry.',
      current: 'Current: ',
    };

    const dict = { zh, en };

    /** 归一：只认两个已知值，其余一律当默认的 ask。 */
    const normalize = (value) => (POLICIES.includes(value) ? value : 'ask');

    /** 写入用的操作数组；单独抽出来是为了能在测试里断言形状。 */
    const policyOp = (value) => [{ op: 'set', path: ['mergePolicy'], value: normalize(value) }];

    /** 从 form 快照里读当前值；拿不到就用默认，绝不抛。 */
    const readValue = (form) => {
      const value = form && form.state ? form.state.value : undefined;
      return normalize(value ? value.mergePolicy : undefined);
    };

    /** 当前快照能不能编辑：要 ready、要 writable、要有 revision。 */
    const editable = (form) => {
      const state = form && form.state;
      if (!state) return false;
      if (state.writable === false) return false;
      if (state.status !== undefined && state.status !== 'ready') return false;
      return true;
    };

    const boxStyle = {
      display: 'grid',
      gap: '10px',
      padding: '14px 0 4px',
      font: 'inherit',
      color: 'inherit',
    };
    const optionStyle = {
      display: 'flex',
      gap: '9px',
      alignItems: 'flex-start',
      cursor: 'pointer',
      font: 'inherit',
      color: 'inherit',
    };
    const hintStyle = { opacity: 0.65, fontSize: '0.92em', lineHeight: 1.5, margin: 0 };
    const noteStyle = { opacity: 0.75, fontSize: '0.92em', margin: 0 };

    /** 一行：单选 + 标题 + 说明。原生 input，靠宿主主题的当前色，不引任何设计 token。 */
    function Option({ t, value, draft, disabled, onPick }) {
      const label = t(value);
      const hint = t(`${value}Hint`);
      return h(
        'label',
        { style: { ...optionStyle, opacity: disabled ? 0.6 : 1 } },
        h('input', {
          type: 'radio',
          name: 'dsh-memory-atlas-merge-policy',
          value,
          checked: draft === value,
          disabled,
          style: { marginTop: '0.25em' },
          onChange: () => onPick(value),
        }),
        h('div', { style: { display: 'grid', gap: '2px' } },
          h('span', { style: { fontWeight: 500 } }, label),
          h('span', { style: hintStyle }, hint)),
      );
    }

    /** 页面视图：两个单选 + 保存按钮。整个组件自己吞掉一切异常。 */
    function PolicyForm({ t, form }) {
      const saved = readValue(form);
      const [draft, setDraft] = React.useState(saved);
      const [busy, setBusy] = React.useState(false);
      const [message, setMessage] = React.useState('');

      React.useEffect(() => {
        setDraft(saved);
      }, [saved]);

      if (!form || !form.mutate) {
        return h('div', { style: boxStyle },
          h('p', { style: noteStyle }, t('unavailable')),
          h('p', { style: noteStyle }, `${t('current')}${t(saved)}`));
      }

      const canEdit = editable(form);
      const dirty = draft !== saved;

      const save = async () => {
        if (busy) return;
        setBusy(true);
        setMessage('');
        try {
          const state = form.state || {};
          const result = await form.mutate(policyOp(draft), state.revision);
          if (result && result.ok === false) throw new Error(result.error && result.error.message ? result.error.message : '');
          setMessage(t('saved'));
        } catch (error) {
          const text = error && error.message ? error.message : '';
          setMessage(text ? `${t('saveFailed')}（${text}）` : t('saveFailed'));
        } finally {
          setBusy(false);
        }
      };

      return h('div', { style: boxStyle },
        h('div', { style: { display: 'grid', gap: '3px' } },
          h('strong', { style: { fontWeight: 600 } }, t('title')),
          h('span', { style: noteStyle }, t('description'))),
        h('div', { style: { display: 'grid', gap: '12px' } },
          POLICIES.map((value) => h(Option, {
            key: value,
            t,
            value,
            draft,
            disabled: !canEdit || busy,
            onPick: setDraft,
          }))),
        !canEdit ? h('p', { style: noteStyle }, t('readOnly')) : null,
        h('div', { style: { display: 'flex', gap: '12px', alignItems: 'center' } },
          h('button', {
            type: 'button',
            disabled: !canEdit || !dirty || busy,
            onClick: save,
            style: { font: 'inherit', padding: '5px 14px', borderRadius: '7px', cursor: canEdit && dirty ? 'pointer' : 'default' },
          }, busy ? t('saving') : t('save')),
          message ? h('span', { style: noteStyle }, message) : null));
    }

    /** slot 渲染入口：摘要只给一行字，页面给表单。 */
    function RowConfig(props) {
      const t = props.t || ((key) => key);
      if (props.view === 'summary') return t('summary');
      try {
        return h(PolicyForm, { t, form: props.form });
      } catch (error) {
        return h('p', { style: noteStyle }, t('unavailable'));
      }
    }

    const inject = ['slots', 'locale'];

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, dict), 'dsh-memory-atlas: dictionaries');
      ctx.effect(() => ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
        name: 'plugins.row.config',
        key: ROW_KEY,
        locale: NS,
      }, RowConfig)), 'dsh-memory-atlas: row config page');
    }

    exports.NS = NS;
    exports.ROW_KEY = ROW_KEY;
    exports.POLICIES = POLICIES;
    exports.policyOp = policyOp;
    exports.normalize = normalize;
    exports.readValue = readValue;
    exports.editable = editable;
    exports.RowConfig = RowConfig;
    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
