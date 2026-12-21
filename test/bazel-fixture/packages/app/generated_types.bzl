"""Builds a declaration tree and a non-TypeScript asset in one action."""

def _generated_types_impl(ctx):
    directory = ctx.actions.declare_directory(ctx.label.name)
    ctx.actions.run_shell(
        arguments = [directory.path],
        outputs = [directory],
        command = """
set -eu
mkdir -p "$1/nested"
cat > "$1/nested/surface.d.ts" <<'EOF'
import type * as K from '~keywords';
export interface GeneratedInterface { [K.treeField]: string }
EOF
printf '%s\\n' "import * as K from '~keywords'; K.ignoredTreeAsset;" > "$1/nested/notes.txt"
""",
    )
    return [DefaultInfo(files = depset([directory]))]

generated_types = rule(implementation = _generated_types_impl)
