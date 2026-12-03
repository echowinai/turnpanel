/** Keep select menus and date editors inside the renderer, where both capture paths and CDP input reach them. */
export const PAGE_PICKERS = `(() => {
  if (globalThis.__turnpanelPickers) return;
  globalThis.__turnpanelPickers = true;
  let host;
  const close = () => { host?.remove(); host = undefined; };
  const show = (field) => {
    close();
    host = document.createElement('div');
    const root = host.attachShadow({mode:'closed'});
    const style = document.createElement('style');
    style.textContent = ':host{position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;background:#0005} form{font:16px system-ui;background:Canvas;color:CanvasText;padding:16px;border:1px solid;max-height:80vh;max-width:90vw;overflow:auto;display:grid;gap:8px} button,input{font:inherit;padding:8px}';
    root.append(style);
    const form = document.createElement('form');
    form.setAttribute('role','dialog');
    form.setAttribute('aria-label',field.labels?.[0]?.textContent || 'Choose a value');
    const commit = (value) => {
      const prototype = field instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, value);
      field.dispatchEvent(new Event('input',{bubbles:true}));
      field.dispatchEvent(new Event('change',{bubbles:true}));
      close(); field.focus();
    };
    if (field instanceof HTMLSelectElement) {
      for (const option of field.options) {
        const button = document.createElement('button'); button.type = 'button';
        button.textContent = option.textContent; button.disabled = option.disabled || option.parentElement?.disabled;
        button.setAttribute('aria-pressed',String(option.selected));
        button.onclick = () => {
          if (field.multiple) { option.selected = !option.selected; button.setAttribute('aria-pressed',String(option.selected));
            field.dispatchEvent(new Event('input',{bubbles:true})); field.dispatchEvent(new Event('change',{bubbles:true}));
          } else commit(option.value);
        };
        form.append(button);
      }
    } else {
      const input = document.createElement('input'); input.type = 'text'; input.value = field.value;
      input.placeholder = ({date:'YYYY-MM-DD',time:'HH:MM',month:'YYYY-MM',week:'YYYY-Www'})[field.type] || 'YYYY-MM-DDTHH:MM';
      input.setAttribute('aria-label','Value');
      const save = document.createElement('button'); save.textContent = 'Set value';
      form.onsubmit = (event) => { event.preventDefault(); const check = field.cloneNode(false); check.value = input.value;
        if (check.validity.valid && (!input.value || check.value)) commit(check.value); else { input.setCustomValidity('Enter a valid value in the shown format.'); input.reportValidity(); } };
      input.oninput = () => input.setCustomValidity('');
      form.append(input,save);
    }
    const cancel = document.createElement('button'); cancel.type = 'button'; cancel.textContent = 'Close'; cancel.onclick = close;
    form.append(cancel); root.append(form); document.documentElement.append(host);
    host.addEventListener('keydown',event => { if(event.key === 'Escape') { event.preventDefault(); close(); field.focus(); } });
    form.querySelector('input,button')?.focus();
  };
  const fieldFor = event => event.composedPath().find(node => node instanceof HTMLSelectElement ||
    (node instanceof HTMLInputElement && ['date','datetime-local','time','month','week'].includes(node.type)));
  for (const name of ['mousedown','click','keydown']) document.addEventListener(name,event => {
    const field = fieldFor(event);
    if (!field || field.disabled || field.readOnly) return;
    if (name === 'keydown' && ![' ','Enter','ArrowDown','F4'].includes(event.key)) return;
    event.preventDefault(); event.stopImmediatePropagation();
    if (name !== 'mousedown') show(field);
  },true);
})();`;
