"""Keyword-aware TypeScript libraries backed by ordinary rules_ts targets."""

load("@aspect_rules_js//js:defs.bzl", "js_binary")
load("@aspect_rules_js//js:libs.bzl", "js_binary_lib")
load("@aspect_rules_js//js:providers.bzl", "JsInfo", "js_info")
load("@aspect_rules_js//npm:providers.bzl", "NpmPackageStoreInfo")
load("@aspect_rules_ts//ts:defs.bzl", "TsConfigInfo", "ts_config", "ts_project")

_TSC = Label("//:keyword_tsc")
_RULES_TS_TSC = Label("@npm_typescript//:tsc")
_TSC_WORKER = Label("@npm_typescript//:tsc_worker")
_VALIDATOR = Label("//:keyword_validator")
_TYPESCRIPT = Label("//:keyword_typescript")

_KeywordPublicInfo = provider(
    doc = "The public keyword interface of a keyword-aware project and its dependencies.",
    fields = {"manifest": "Merged keywords referenced by the project's reachable declarations."},
)
_KeywordDependenciesInfo = provider(
    doc = "Public keyword interfaces reachable through rule dependencies.",
    fields = {
        "sources": "First-party sources for the editor only.",
        "editor_npm": "Transitive npm summaries independent of TypeScript compilation.",
        "manifests": "A depset of public keyword manifests.",
        "declaration_trees": "A depset of declared directories with TypeScript declaration inputs.",
    },
)

_KeywordInputsInfo = provider(
    doc = "Shared dependency inputs for type generation, declaration validation and the editor.",
    fields = {
        "manifests": "Public manifests and shared npm summaries.",
        "declaration_trees": "Generated declaration directories.",
        "editor_npm": "Only npm summaries, including those behind project boundaries.",
    },
)

def _declaration_path(file):
    return file.path if file.basename.endswith((".d.ts", ".d.mts", ".d.cts")) else None

_EDGES = ["deps", "srcs", "types", "library"]

_NpmSummaryInfo = provider(
    doc = "The installed package trees and their reusable keyword summaries.",
    fields = {
        "trees": "Unique package directory artifacts in this store closure.",
        "manifests": "Summaries covering exactly those trees.",
    },
)

def _summarize(ctx, target, trees, shared = []):
    if not trees:
        return depset(transitive = shared)

    # Use the store or explicit link group as the cache boundary. Shared
    # branches already have their own actions. An empty output directory
    # contributes no manifest arguments when expanded by consumers.
    summary = ctx.actions.declare_directory("_keywords/%s/npm" % target.label.name)
    _run(ctx, ctx.attr._extract[DefaultInfo].files_to_run, summary, depset(), [summary], "KeywordNpm", npm_trees = trees)
    return depset([summary], transitive = shared)

def _covered(trees, remaining):
    if len(trees) > len(remaining):
        return False
    for tree in trees:
        if tree not in remaining:
            return False
    return True

# A flattened store has one package target per member. Its ref_deps still
# identify direct edges. Count distinct parents, not aliases or self-edges.
def _shared_keys(children):
    parents = {}
    shared = {}
    for child in children:
        info = child[NpmPackageStoreInfo]
        for ref in info.ref_deps:
            key = ref[NpmPackageStoreInfo].key
            if key == info.key:
                continue
            if key in parents and parents[key] != info.key:
                shared[key] = True
            parents[key] = info.key
    return shared

_NpmBranchInfo = provider(
    doc = "An installed branch or a package with outgoing references in a flattened store.",
    fields = ["trees", "manifests"],
)

def _npm_branch_impl(target, ctx):
    info = target[NpmPackageStoreInfo]
    trees = [file for file in info.transitive_files.to_list() if file.is_directory]

    # Batch terminal leaves with their parent. For a flattened branch, only
    # consumers that see multiple incoming edges request its separate output.
    if not trees or (len(trees) == 1 and not info.ref_deps):
        return []

    remaining = {tree: True for tree in trees}
    shared = []
    deps = getattr(ctx.rule.attr, "deps", {})
    if type(deps) == "dict":
        children = [dep for dep in deps if type(dep) == "Target" and NpmPackageStoreInfo in dep and _NpmBranchInfo in dep]
        keys = _shared_keys(children) if not getattr(ctx.rule.attr, "src", None) else {}
        for dep in children:
            child = dep[_NpmBranchInfo]
            if len(child.trees) == 1 and dep[NpmPackageStoreInfo].key not in keys:
                continue

            # The provider's actual files remain authoritative for platform
            # selection, lifecycle outputs and partial overlaps.
            if _covered(child.trees, remaining):
                shared.append(child.manifests)
                for tree in child.trees:
                    remaining.pop(tree)
    manifests = _summarize(ctx, target, depset(remaining.keys()), shared)
    return [_NpmBranchInfo(trees = trees, manifests = manifests)]

def _executable(name):
    return attr.label(executable = True, cfg = "exec", default = Label("//:" + name))

_npm_branch = aspect(
    implementation = _npm_branch_impl,
    attr_aspects = ["deps"],
    required_providers = [NpmPackageStoreInfo],
    attrs = {"_extract": _executable("keyword_extract")},
)

def _npm_summary_impl(target, ctx):
    if _NpmBranchInfo in target:
        branch = target[_NpmBranchInfo]
        return [_NpmSummaryInfo(trees = depset(branch.trees), manifests = branch.manifests)]
    if NpmPackageStoreInfo in target:
        files = target[NpmPackageStoreInfo].transitive_files
        trees = depset([file for file in files.to_list() if file.is_directory])
        return [_NpmSummaryInfo(trees = trees, manifests = _summarize(ctx, target, trees))]
    src = getattr(ctx.rule.attr, "src", None)
    if type(src) == "Target" and NpmPackageStoreInfo in src and _NpmSummaryInfo in src:
        return [src[_NpmSummaryInfo]]
    return []

_npm_summary = aspect(
    implementation = _npm_summary_impl,
    attr_aspects = ["src"],
    requires = [_npm_branch],
    required_providers = [[JsInfo], [NpmPackageStoreInfo]],
    attrs = {"_extract": _executable("keyword_extract")},
)

def _npm_inputs(target, ctx):
    if _NpmSummaryInfo in target:
        return target[_NpmSummaryInfo].manifests
    if not ctx.rule or ctx.rule.kind != "js_library" or ctx.rule.attr.types:
        return None

    # npm_link_all_packages uses srcs for scope targets. Only combine pure
    # groups of links, never bypass a library's sources or public interface.
    deps = ctx.rule.attr.srcs + ctx.rule.attr.deps
    if len(deps) < 2 or not all([_NpmSummaryInfo in dep for dep in deps]):
        return None
    trees = depset(transitive = [dep[_NpmSummaryInfo].trees for dep in deps])
    return _summarize(ctx, target, trees)

def _keyword_dependencies_impl(target, ctx):
    edges = []
    sources = []
    trees = []
    summary = _npm_inputs(target, ctx)
    if summary != None:
        return [_KeywordDependenciesInfo(
            sources = depset(),
            editor_npm = summary,
            manifests = summary,
            declaration_trees = depset(),
        )]
    if ctx.rule:
        for name in _EDGES:
            inputs = getattr(ctx.rule.attr, name, [])
            for dep in inputs if type(inputs) == "list" else [inputs]:
                if type(dep) == "Target" and _KeywordDependenciesInfo in dep:
                    edges.append(dep[_KeywordDependenciesInfo])
        for name in ["srcs", "types"]:
            for file in getattr(ctx.rule.files, name, []):
                if file.is_source and not file.owner.workspace_name and not target.label.workspace_name:
                    sources.append(file)
                if JsInfo in target and file.is_directory:
                    trees.append(file)
        if JsInfo in target and _KeywordInputsInfo not in target:
            trees.extend([file for file in target[DefaultInfo].files.to_list() if file.is_directory and file.owner == target.label])

    # Editor sources cross project boundaries without requesting compilation.
    # Type checking stops at each project's validated public interface.
    if _KeywordInputsInfo in target:
        inputs = target[_KeywordInputsInfo]
        editor_npm = inputs.editor_npm
        manifests = inputs.manifests
        declaration_trees = inputs.declaration_trees
        if _KeywordPublicInfo in target:
            manifests = depset([target[_KeywordPublicInfo].manifest])
            declaration_trees = depset()
    else:
        editor_npm = depset(transitive = [edge.editor_npm for edge in edges])
        manifests = depset(transitive = [edge.manifests for edge in edges])
        declaration_trees = depset(trees, transitive = [edge.declaration_trees for edge in edges])
    return [_KeywordDependenciesInfo(
        sources = depset(sources, transitive = [edge.sources for edge in edges]),
        editor_npm = editor_npm,
        manifests = manifests,
        declaration_trees = declaration_trees,
    )]

_keyword_dependencies = aspect(
    implementation = _keyword_dependencies_impl,
    attr_aspects = _EDGES,
    requires = [_npm_summary],
    attrs = {"_extract": _executable("keyword_extract")},
)

def _run(ctx, executable, output, files, outputs, mnemonic, extra_inputs = depset(), values = [], config_inputs = depset(), tools = [], declaration_trees = depset(), npm_trees = depset()):
    args = ctx.actions.args()
    args.use_param_file("@%s", use_always = True)
    args.set_param_file_format("multiline")
    args.add_all([output], expand_directories = False)
    args.add_all(files)
    args.add_all(declaration_trees, map_each = _declaration_path)
    if npm_trees:
        args.add("--npm")
        args.add_all(npm_trees, expand_directories = False)
    args.add_all(values, expand_directories = False)
    args.add_all(config_inputs)
    js_binary_lib.run_binary_action(
        ctx,
        executable = executable,
        arguments = [args],
        inputs = depset(transitive = [files, extra_inputs, config_inputs, declaration_trees, npm_trees]),
        outputs = outputs,
        tools = tools,
        env = {"JS_BINARY__NO_CD_BINDIR": "1"},
        execution_requirements = {"block-network": "1"},
        mnemonic = mnemonic,
    )

def _project_inputs(ctx):
    edges = [dep[_KeywordDependenciesInfo] for dep in ctx.attr.deps if _KeywordDependenciesInfo in dep]
    return _KeywordInputsInfo(
        manifests = depset(transitive = [edge.manifests for edge in edges]),
        declaration_trees = depset(transitive = [edge.declaration_trees for edge in edges]),
        editor_npm = depset(transitive = [edge.editor_npm for edge in edges]),
    )

def _context_impl(ctx):
    inputs = _project_inputs(ctx)
    source_manifest = ctx.actions.declare_file(ctx.label.name + ".source.keywords.jsonl")
    srcs = [
        f
        for f in ctx.files.srcs
        if f.extension in ("ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs")
    ]
    _run(ctx, ctx.attr._extract[DefaultInfo].files_to_run, source_manifest, depset(srcs), [source_manifest], "KeywordSource", declaration_trees = inputs.declaration_trees)

    directory = ctx.label.name
    types = [
        ctx.actions.declare_file(directory + "/" + filename)
        for filename in ["index.d.ts", "public.d.ts", "raw.d.ts"]
    ]
    metadata = ctx.actions.declare_file(directory + "/package.json")
    manifests = depset([source_manifest], transitive = [inputs.manifests])
    _run(ctx, ctx.attr._types[DefaultInfo].files_to_run, metadata, manifests, types + [metadata], "KeywordTypes")

    config = ctx.actions.declare_file(ctx.label.name + ".json")
    base_inputs = ctx.attr.base[TsConfigInfo].deps
    compiler = ctx.attr.tsc

    # A native TypeScript package resolves its platform binary from the tool's
    # execroot data, which includes the links created by rules_ts.
    compiler_data = depset()
    if OutputGroupInfo in compiler:
        compiler_data = getattr(compiler[OutputGroupInfo], "execroot_data_files", depset())
    _run(
        ctx,
        ctx.attr._config[DefaultInfo].files_to_run,
        config,
        depset([ctx.file.base]),
        [config],
        "KeywordConfig",
        extra_inputs = depset([ctx.file.typescript], transitive = [compiler_data]),
        # The config references this path. Only tsc needs the generated files as inputs.
        values = [metadata, "true" if ctx.attr.declaration else "false", ctx.file.typescript],
        config_inputs = base_inputs,
        tools = [compiler[DefaultInfo].files_to_run],
    )
    return [
        inputs,
        DefaultInfo(files = depset([config])),
        TsConfigInfo(deps = depset([config], transitive = [base_inputs])),
        js_info(target = ctx.label, types = depset(types), transitive_types = depset(types + [metadata])),
    ]

_context = rule(
    implementation = _context_impl,
    attrs = {
        "srcs": attr.label_list(allow_files = True),
        "deps": attr.label_list(aspects = [_keyword_dependencies]),
        "base": attr.label(allow_single_file = [".json"], providers = [TsConfigInfo], mandatory = True),
        "declaration": attr.bool(mandatory = True),
        "tsc": attr.label(executable = True, cfg = "exec", mandatory = True),
        "typescript": attr.label(allow_single_file = True, cfg = "exec", mandatory = True),
        "_config": _executable("keyword_config"),
        "_extract": _executable("keyword_extract"),
        "_types": _executable("keyword_types"),
    },
)

def _library_impl(ctx):
    dependencies = ctx.attr.context[_KeywordInputsInfo]
    library = ctx.attr.library
    types = library[JsInfo].types.to_list()
    declared_types = [file for file in types if _declaration_path(file) != None]
    declaration_trees = depset([file for file in types if file.is_directory], transitive = [dependencies.declaration_trees])
    providers = [
        dependencies,
        library[DefaultInfo],
        library[JsInfo],
        library[TsConfigInfo],
        library[InstrumentedFilesInfo],
    ]
    if not declared_types and not declaration_trees:
        return providers + [library[OutputGroupInfo]]

    manifest = ctx.actions.declare_file(ctx.label.name + ".public.keywords.jsonl")
    inputs = depset(declared_types, transitive = [dependencies.manifests])
    _run(ctx, ctx.attr._extract[DefaultInfo].files_to_run, manifest, inputs, [manifest], "KeywordPublic", declaration_trees = declaration_trees)

    # Validate emitted declarations even when the producer is built on its own.
    groups = {key: getattr(library[OutputGroupInfo], key) for key in dir(library[OutputGroupInfo])}
    groups["_validation"] = depset([manifest], transitive = [groups.get("_validation", depset())])
    return providers + [OutputGroupInfo(**groups), _KeywordPublicInfo(manifest = manifest)]

_library = rule(
    implementation = _library_impl,
    attrs = {
        "library": attr.label(mandatory = True, providers = [JsInfo, TsConfigInfo]),
        "context": attr.label(mandatory = True, providers = [_KeywordInputsInfo]),
        "_extract": _executable("keyword_extract"),
    },
)

def keyword_ts_project(
        name,
        srcs,
        tsconfig = "tsconfig.json",
        deps = [],
        declaration = True,
        transpiler = "tsc",
        no_emit = False,
        emit_declaration_only = False,
        declaration_transpiler = None,
        isolated_typecheck = False,
        extends = None,
        tsc = None,
        typescript = None,
        **kwargs):
    """Build a rules_ts project with keyword declarations and public type validation.

    Args:
        name: Name of the public library target.
        srcs: Labels of the inputs to the TypeScript project and keyword extractor.
        tsconfig: Label of a tsconfig file or rules_ts ts_config target. Defaults to the package tsconfig.json.
        deps: TypeScript dependencies of this target.
        declaration: Whether to emit TypeScript declarations.
        transpiler: The transpiler passed to ts_project.
        no_emit: The no_emit attribute passed to ts_project.
        emit_declaration_only: The emit_declaration_only attribute passed to ts_project.
        declaration_transpiler: The declaration_transpiler passed to ts_project.
        isolated_typecheck: The isolated_typecheck attribute passed to ts_project.
        extends: Optional label for the config extended by the base config.
        tsc: Optional custom compiler executable. Defaults to the selected rules_ts compiler.
        typescript: TypeScript package directory belonging to a custom tsc executable.
        **kwargs: Additional ts_project attributes such as visibility or tags.
    """

    common = {
        key: kwargs[key]
        for key in ("testonly", "tags", "target_compatible_with")
        if key in kwargs
    }
    visibility = kwargs.pop("visibility", None)

    if type(tsc) == "string":
        tsc = native.package_relative_label(tsc)
    if tsc == None or tsc == _TSC or tsc == _RULES_TS_TSC:
        if typescript != None:
            fail("typescript is only needed with a custom tsc.", attr = "typescript")
        tsc = _TSC
        typescript = _TYPESCRIPT
    elif typescript == None:
        fail("Set typescript to the package directory used by the custom tsc.", attr = "typescript")
    elif kwargs.get("validate", True) and "validator" not in kwargs:
        fail("Set validator to the validator for the custom tsc, or use validate = False.", attr = "validator")

    worker = kwargs.get("tsc_worker")
    if type(worker) == "string":
        worker = native.package_relative_label(worker)
    if worker == None or worker == _TSC_WORKER:
        # The resolved Label bypasses rules_ts's check against its default
        # string label. Native TypeScript has no default persistent worker.
        kwargs["tsc_worker"] = _TSC_WORKER
        kwargs["supports_workers"] = 0
    kwargs.setdefault("validator", _VALIDATOR)
    kwargs.setdefault("supports_workers", 0)

    # ts_config copies an ordinary source config to the output tree and propagates
    # the declared inputs of a preexisting ts_config used as the base.
    ts_config(
        name = name + "_keyword_base",
        src = tsconfig,
        deps = [tsconfig] + ([extends] if extends != None else []),
        visibility = ["//visibility:private"],
        **common
    )
    _context(
        name = name + "_keyword_config",
        srcs = srcs,
        deps = deps,
        base = ":" + name + "_keyword_base",
        declaration = declaration,
        tsc = tsc,
        typescript = typescript,
        visibility = ["//visibility:private"],
        **common
    )
    ts_project(
        name = name + "_ts",
        srcs = srcs,
        deps = deps,
        tsconfig = ":" + name + "_keyword_config",
        declaration = declaration,
        transpiler = transpiler,
        no_emit = no_emit,
        emit_declaration_only = emit_declaration_only,
        declaration_transpiler = declaration_transpiler,
        isolated_typecheck = isolated_typecheck,
        tsc = tsc,
        visibility = ["//visibility:private"],
        **kwargs
    )
    _library(
        name = name,
        library = ":" + name + "_ts",
        context = ":" + name + "_keyword_config",
        visibility = visibility,
        **common
    )

    if native.existing_rule(name + "_ts_types") != None:
        native.filegroup(
            name = name + "_types",
            srcs = [":" + name],
            output_group = "types",
            visibility = visibility,
            **common
        )

    # Forward the helpers rules_ts actually creates. The public filegroups use
    # our validated target so they retain the producer's validation actions.
    for group in ("typecheck", "transitive_typecheck"):
        upstream = name + "_ts_" + group
        if native.existing_rule(upstream) != None:
            tags = common.get("tags", []) + (["manual"] if group == "transitive_typecheck" else [])
            target_name = name + "_" + group
            native.filegroup(
                name = target_name,
                srcs = [":" + name],
                output_group = group,
                visibility = visibility,
                testonly = common.get("testonly"),
                target_compatible_with = common.get("target_compatible_with"),
                tags = tags,
            )
            native.test_suite(
                name = target_name + "_test",
                tests = [":" + upstream + "_test"],
                visibility = visibility,
                tags = tags,
            )

def _editor_manifest_impl(ctx):
    inputs = [dep[_KeywordDependenciesInfo] for dep in ctx.attr.deps]
    files = depset(transitive = [info.sources for info in inputs])
    args = ctx.actions.args()
    args.set_param_file_format("multiline")
    args.add_all(files)
    ctx.actions.write(ctx.outputs.sources, args)
    summaries = depset(transitive = [info.editor_npm for info in inputs])
    summary = ctx.outputs.packages
    if summaries:
        _run(ctx, ctx.attr._extract[DefaultInfo].files_to_run, summary, summaries, [summary], "KeywordEditorNpm")
    else:
        ctx.actions.write(summary, "")

_editor_manifest = rule(
    implementation = _editor_manifest_impl,
    attrs = {
        "deps": attr.label_list(aspects = [_keyword_dependencies], allow_empty = False),
        "sources": attr.output(mandatory = True),
        "packages": attr.output(mandatory = True),
        "_extract": _executable("keyword_extract"),
    },
)

def keyword_ide(name, deps, **kwargs):
    """Generate editor declarations for first-party sources reachable from deps.

    Args:
        name: Name of the bazel run target.
        deps: Application or library targets to include.
        **kwargs: Additional js_binary attributes, such as visibility.
    """
    manifest = name + "_sources"
    sources = manifest + ".txt"
    packages = manifest + ".keywords.jsonl"
    _editor_manifest(
        name = manifest,
        sources = sources,
        packages = packages,
        deps = deps,
        testonly = kwargs.get("testonly"),
        visibility = ["//visibility:private"],
    )
    js_binary(
        name = name,
        entry_point = Label("//:keyword_cli"),
        data = [":" + sources, ":" + packages, Label("//:adapters")],
        args = ["--bazel-sources", "$(rootpath :%s)" % sources, "$(rootpath :%s)" % packages],
        **kwargs
    )
