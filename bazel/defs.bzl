"""Keyword-aware TypeScript libraries backed by ordinary rules_ts targets."""

load("@aspect_rules_js//js:libs.bzl", "js_binary_lib")
load("@aspect_rules_js//js:providers.bzl", "JsInfo", "js_info")
load("@aspect_rules_ts//ts:defs.bzl", "TsConfigInfo", "ts_config", "ts_project")

_TSC = Label("@npm_typescript//:tsc")
_TSC_WORKER = Label("@npm_typescript//:tsc_worker")
_VALIDATOR = Label("@npm_typescript//:validator")
_TYPESCRIPT = Label("@npm_typescript//:node_modules/typescript/dir")
_BLOCK_NETWORK = "block-network"
_NO_REMOTE = "no-remote"

_KeywordPublicInfo = provider(
    doc = "The public keyword interface of a keyword-aware project and its dependencies.",
    fields = {"manifest": "Merged keywords referenced by the project's reachable declarations."},
)
_KeywordDependenciesInfo = provider(
    doc = "Public keyword interfaces reachable through deps.",
    fields = {"manifests": "A depset of public keyword manifests."},
)

def _dependency_manifests(deps):
    return [dep[_KeywordDependenciesInfo].manifests for dep in deps if _KeywordDependenciesInfo in dep]

def _keyword_dependencies_impl(target, ctx):
    if _KeywordPublicInfo in target:
        return [_KeywordDependenciesInfo(manifests = depset([target[_KeywordPublicInfo].manifest]))]

    # Plain rules forward the nearest keyword summaries without running an action.
    deps = getattr(ctx.rule.attr, "deps", []) if ctx.rule else []
    manifests = depset(
        transitive = _dependency_manifests(deps) if type(deps) == "list" else [],
    )
    return [_KeywordDependenciesInfo(manifests = manifests)]

_keyword_dependencies = aspect(
    implementation = _keyword_dependencies_impl,
    attr_aspects = ["deps"],
)

def _run(ctx, executable, output, files, outputs, mnemonic, extra_inputs = depset(), values = [], config_inputs = depset(), tools = []):
    args = ctx.actions.args()
    args.use_param_file("@%s", use_always = True)
    args.set_param_file_format("multiline")
    args.add(output)
    args.add_all(files)
    args.add_all(values, expand_directories = False)
    args.add_all(config_inputs)
    js_binary_lib.run_binary_action(
        ctx,
        executable = executable,
        arguments = [args],
        inputs = depset(transitive = [files, extra_inputs, config_inputs]),
        outputs = outputs,
        tools = tools,
        env = {"JS_BINARY__NO_CD_BINDIR": "1"},
        execution_requirements = {
            tag: "1"
            for tag in [_BLOCK_NETWORK, _NO_REMOTE]
            if tag in ctx.attr.tags
        },
        mnemonic = mnemonic,
    )

def _context_impl(ctx):
    source_manifest = ctx.actions.declare_file(ctx.label.name + ".source.keywords.jsonl")
    srcs = [
        f
        for f in ctx.files.srcs
        if f.extension in ("ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs")
    ]
    _run(ctx, ctx.attr._extract[DefaultInfo].files_to_run, source_manifest, depset(srcs), [source_manifest], "KeywordSource")

    directory = ctx.label.name
    types = [
        ctx.actions.declare_file(directory + "/" + filename)
        for filename in ["index.d.ts", "public.d.ts", "raw.d.ts"]
    ]
    metadata = ctx.actions.declare_file(directory + "/package.json")
    manifests = depset([source_manifest], transitive = _dependency_manifests(ctx.attr.deps))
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
        depset([ctx.file.typescript], transitive = [compiler_data]),
        # The config references this path. Only tsc needs the generated files as inputs.
        [metadata, "true" if ctx.attr.declaration else "false", ctx.file.typescript],
        config_inputs = base_inputs,
        tools = [compiler[DefaultInfo].files_to_run],
    )
    return [
        DefaultInfo(files = depset([config])),
        TsConfigInfo(deps = depset([config], transitive = [base_inputs])),
        js_info(target = ctx.label, types = depset(types), transitive_types = depset(types + [metadata])),
    ]

def _executable(name):
    return attr.label(executable = True, cfg = "exec", default = Label("//:" + name))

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
    library = ctx.attr.library
    declared_types = [
        f
        for f in library[JsInfo].types.to_list()
        if f.basename.endswith(".d.ts") or f.basename.endswith(".d.mts") or f.basename.endswith(".d.cts")
    ]
    providers = [
        library[DefaultInfo],
        library[JsInfo],
        library[TsConfigInfo],
        library[InstrumentedFilesInfo],
    ]
    if not declared_types:
        return providers + [library[OutputGroupInfo]]

    manifest = ctx.actions.declare_file(ctx.label.name + ".public.keywords.jsonl")
    inputs = depset(declared_types, transitive = _dependency_manifests(ctx.attr.deps))
    _run(ctx, ctx.attr._extract[DefaultInfo].files_to_run, manifest, inputs, [manifest], "KeywordPublic")

    # Validate emitted declarations even when the producer is built on its own.
    groups = {key: getattr(library[OutputGroupInfo], key) for key in dir(library[OutputGroupInfo])}
    groups["_validation"] = depset([manifest], transitive = [groups.get("_validation", depset())])
    return providers + [OutputGroupInfo(**groups), _KeywordPublicInfo(manifest = manifest)]

_library = rule(
    implementation = _library_impl,
    attrs = {
        "library": attr.label(mandatory = True, providers = [JsInfo, TsConfigInfo]),
        "deps": attr.label_list(aspects = [_keyword_dependencies]),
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
        allow_remote = False,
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
        allow_remote: Allow configured remote execution and caching of the target's source and declaration inputs.
        **kwargs: Additional ts_project attributes such as visibility or tags.
    """

    tags = kwargs.get("tags", [])
    execution_tags = [_BLOCK_NETWORK] if allow_remote else [_BLOCK_NETWORK, _NO_REMOTE]
    kwargs["tags"] = tags + [tag for tag in execution_tags if tag not in tags]
    common = {
        key: kwargs[key]
        for key in ("testonly", "tags", "target_compatible_with")
        if key in kwargs
    }
    visibility = kwargs.pop("visibility", None)

    if type(tsc) == "string":
        tsc = native.package_relative_label(tsc)
    if tsc == None or tsc == _TSC:
        if typescript != None:
            fail("typescript is only needed with a custom tsc.", attr = "typescript")
        tsc = _TSC
        typescript = _TYPESCRIPT
    elif typescript == None:
        fail("Set typescript to the package directory used by the custom tsc.", attr = "typescript")
    elif kwargs.get("validate", True) and "validator" not in kwargs:
        fail("Set validator to the validator for the custom tsc, or use validate = False.", attr = "validator")

    kwargs.setdefault("tsc_worker", _TSC_WORKER)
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
        deps = deps,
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
