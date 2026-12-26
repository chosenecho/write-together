"""Validate fixtures before provisioning the isolated runtime."""
REQUIRED = {
    'w01-w03-create-reveal-replace-undo-close.yaml',
    'w02-markdown-format-source.yaml',
    'w03-w05-ambiguous-occurrence-replace.yaml',
    'w04-quote-selection-preview.yaml',
    'w05-w07-insert-delete-undo-redo.yaml',
    'w06-native-edit-undo.yaml',
    'w08-switch-drafts-reopen-close.yaml',
    'wr01-wr03-reread.yaml',
    'wr04-turn-undo-redo.yaml',
    'wr05-draft-management.yaml',
    'wr05-dirty-copy.yaml',
    'w07-keyboard.yaml',
    'w03-long-reveal.yaml',
    'w09-autosave.yaml',
    'w06-range.yaml',
    'wr03-isolated.yaml',
}


def discover(folder, prefix):
    paths = sorted(folder.glob('*.yaml'))
    missing = {n for n in REQUIRED if n.startswith(prefix)} - {p.name for p in paths}
    if missing:
        raise ValueError(f'missing scenarios: {sorted(missing)}')
    return [p for p in paths if p.name.startswith(prefix)]


def keys(value, allowed, required=''):
    if not isinstance(value, dict) or not value or set(value) - set(allowed.split()) or set(required.split()) - set(value):
        raise ValueError(f'expected fields {allowed}, required {required}, got {value!r}')


def items(value):
    if not isinstance(value, list) or not value:
        raise ValueError(f'expected nonempty list: {value!r}')
    return value


def strings(value):
    if not all(isinstance(v, str) and v.strip() for v in items(value)):
        raise ValueError(f'expected nonempty strings: {value!r}')


def locator(spec):
    keys(spec, 'scope role name label text exact state contains value')
    if (not any(spec.get(k) for k in ('role','label','text'))
            or spec.get('state','visible') not in ('visible','hidden')
            or spec.get('scope','page') not in ('page','composer','footer','dialog','main','tab')):
        raise ValueError(f'invalid locator {spec}')


def actions(seq):
    for a in items(seq):
        modes = 'click press fill wait sequence select_source copy_selection clipboard dirty_check clock'
        keys(a, modes + ' occurrence replace_with value prefill')
        if len(set(a) & set(modes.split())) != 1:
            raise ValueError(f'invalid action {a}')
        if 'dirty_check' in a:
            keys(a['dirty_check'],'path disk','path disk')
        if 'sequence' in a:
            actions(a['sequence'])
        for k in ('click','fill'):
            if k in a:
                locator(a[k])


def validate_step(step):
    keys(step,'say script reply before_send after_read do expect case before_tools','expect')
    if ('say' in step) == ('do' in step) or ('say' in step) != ('script' in step):
        raise ValueError('expected do or say with script')
    for k in ('do','before_send','after_read'):
        if k in step:
            actions(step[k])
    if 'before_tools' in step:
        keys(step['before_tools'],'path text disk','path text disk')
    want = step['expect']
    if 'saves' in want and want['saves'] != []:
        strings(want['saves'])
    keys(want,'tools ui files unchanged quote highlight no_save saves')
    if not any(want.get(k) for k in ('ui','files','unchanged','tools','highlight')):
        raise ValueError('no assertions')
    for k in ('ui','tools','unchanged','no_save'):
        if k in want:
            items(want[k])
    for k in ('unchanged','no_save'):
        if k in want:
            strings(want[k])
    for spec in want.get('ui',[]):
        locator(spec)
    if 'files' in want:
        if not want['files']:
            raise ValueError('no file assertions')
        for rule in want['files'].values():
            keys(rule,'equals contains absent exists')
            for k in ('contains','absent'):
                if k in rule:
                    strings(rule[k])
    if 'highlight' in want:
        keys(want['highlight'],'text line column','text line column')
    script = step.get('script', [])
    tools = want.get('tools', [])
    if not isinstance(script,list) or len(script) != len(tools):
        raise ValueError('script and expected call counts differ')
    pauses = 0
    for i,(plan,rule) in enumerate(zip(script,tools)):
        keys(plan,'tool args pause_after_read','tool args')
        keys(rule,'name args result_contains error_contains','name')
        if any(plan['args'].get(k) != v for k,v in rule.get('args',{}).items()):
            raise ValueError('script and expected arguments differ')
        if plan['tool'] != rule['name']:
            raise ValueError('script and expected tool differ')
        for k in ('result_contains','error_contains'):
            if k in rule:
                strings(rule[k])
        if 'pause_after_read' in plan:
            pauses += 1
            pause = plan['pause_after_read']
            keys(pause,'path contains','path contains')
            strings(pause['contains'])
            if not i or script[i-1]['tool'] != 'read' or script[i-1]['args']['file_path'] != pause['path']:
                raise ValueError('pause requires matching read')
    if pauses != int('after_read' in step):
        raise ValueError('pause and intervention must be paired')


def validate(sc):
    keys(sc,'id title plugins covers steps','id title plugins covers steps')
    strings(sc['covers'])
    if sc['plugins'] != ['writing']:
        raise ValueError('only writing may be loaded')
    for i,step in enumerate(items(sc['steps']),1):
        try:
            validate_step(step)
        except (ValueError, KeyError, TypeError, AttributeError) as error:
            raise ValueError(f"{sc['id']} step {i}: {error}") from error
