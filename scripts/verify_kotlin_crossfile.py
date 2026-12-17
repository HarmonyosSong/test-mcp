"""Read-only Kotlin cross-file checks using known source positions.

Known-line readback is separate from navigation-discovered readback."""

import argparse
import asyncio
import hashlib
import json
import os
from pathlib import Path
from time import perf_counter

from harmony_repo_mcp import import_callers
from harmony_repo_mcp.code_index import CodeIndexBackend
from harmony_repo_mcp.inspector import ProjectInspector

YOUNG = 'apphome/src/main/java/com/xes/jazhanghui/activity/mvp/navigator/view/dialog/YoungModeDialogUtil.kt'
HOME = 'apphome/src/main/java/com/xes/jazhanghui/activity/mvp/home/HomeActivity.kt'
FONT = 'common_ktx/src/main/java/com/tal/xes/app/common/ktx/ext/view/FontView.kt'
CARD = 'atc_course/src/main/java/com/tal/xes/business/atc/widget/TransfClassConfirmCardView.kt'
DEFAULT_ROOT = '.data/workspaces/registry-535a93b85d26852d7c15/f604488268683e40fbed8d25c697969d6f8af3a2'


async def verify(root):
    os.environ.update(HARMONY_AGENT_CODE_INDEX_MODE='builtin', HARMONY_AGENT_CODE_INDEX_COMMAND='')
    inspector = ProjectInspector(root)
    backend = CodeIndexBackend(inspector)
    paths = (YOUNG, HOME, FONT, CARD)
    before = {path: hashlib.sha256((root / path).read_bytes()).hexdigest() for path in paths}
    requests = []
    reads = []
    cases = []

    async def query(method, *args, **kwargs):
        started = perf_counter()
        result = await getattr(backend, method)(*args, **kwargs)
        requests.append({'method': method, 'args': args, 'kwargs': kwargs,
                         'seconds': round(perf_counter() - started, 6),
                         'response_characters': len(json.dumps(result, ensure_ascii=False))})
        return result

    def read(path, start, end):
        result = inspector.read_project_file(path, start_line=start, end_line=end)
        reads.append({'path': path, 'start_line': start, 'end_line': end, 'content': result.content})
        return result.content

    try:
        for label, path, name, line, caller, call_line, enclosing, outer in (
            ('young_mode', YOUNG, 'getFirstYoungModeDialog', 26, HOME, 1282, 'showYoungModeDialog', 1281),
            ('font_typeface', FONT, 'getTypeface', 18, CARD, 210, 'showCouponInfo', 195),
        ):
            outline = await query('file_outline', path)
            nav = outline.get('navigation', {})
            rows = [dict(zip(nav.get('cols', []), row)) for row in nav.get('rows', [])]
            target = next((row for row in rows if row.get('name') == name and int(row['lines'].split('-')[0]) == line), None)
            case = {'name': label, 'target': target, 'outline': outline, 'queries': [], 'readback': []}
            case['readback'].append(read(path, max(1, line - 2), line + 8))
            case['readback'].append(read(caller, max(1, min(outer, call_line) - 2), call_line + 2))
            for number, source_line in enumerate((root / caller).read_text().splitlines(), 1):
                if source_line.startswith('import ') and name in source_line:
                    case['readback'].append(read(caller, number, number))
            found = False
            if target:
                for preferred in (None, caller):
                    result = await query('trace', target['qn'], depth=1, limit=20,
                                         **({'preferred_caller': preferred} if preferred else {}))
                    case['queries'].append({'preferred_caller': preferred, 'result': result})
                    navigation = result.get('navigation', {})
                    sites = list(navigation.get('locations', []))
                    for section in ('import_navigation', 'receiver_navigation', 'method_navigation'):
                        sites.extend(navigation.get(section, {}).get('locations', []))
                    matched = [site for site in sites if site.get('path') == caller and site.get('call_line') == call_line]
                    found |= bool(matched)
                    for site in matched:
                        case['readback'].append(read(caller, site['start_line'], min(site['end_line'], site['start_line'] + 3)))
            case['passed'] = bool(target) and found and name + '(' in case['readback'][1] and enclosing in case['readback'][1]
            if not case['passed']:
                case['reason'] = ('Expected caller absent from navigation. Known-line readback '
                                  'confirms the declaration, imported name and call site. '
                                  'The scan may be limited or declaration binding may remain ambiguous.')
            cases.append(case)
    finally:
        await backend.aclose()
    after = {path: hashlib.sha256((root / path).read_bytes()).hexdigest() for path in paths}
    return {'engine': 'builtin', 'snapshot': str(root), 'source_sha256': before,
            'source_unchanged': before == after,
            'scan_budget': {'max_files': import_callers.MAX_FILES, 'max_bytes': import_callers.MAX_BYTES,
                            'max_file_bytes': import_callers.MAX_FILE_BYTES}, 'cases': cases,
            'passed_count': sum(case['passed'] for case in cases),
            'failed_count': sum(not case['passed'] for case in cases),
            'cost': {'navigation_requests': len(requests), 'read_requests': len(reads),
                     'read_characters': sum(len(row['content']) for row in reads),
                     'seconds': round(sum(row['seconds'] for row in requests), 6)},
            'requests': requests, 'reads': reads}


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path(DEFAULT_ROOT))
    parser.add_argument('--output', type=Path, default=Path('experiments/code_index/kotlin-crossfile-2026-12-16.json'))
    args = parser.parse_args()
    report = await verify(args.root.resolve())
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({key: report[key] for key in ('passed_count', 'failed_count', 'source_unchanged', 'cost')}))
    if report['failed_count'] or not report['source_unchanged']:
        raise SystemExit(1)


if __name__ == '__main__':
    asyncio.run(main())
