"""Keyword-aware TypeScript libraries backed by ordinary rules_ts targets."""

load("@aspect_rules_js//js:libs.bzl", "js_binary_lib")
load("@aspect_rules_js//js:providers.bzl", "JsInfo", "js_info")
load("@aspect_rules_ts//ts:defs.bzl", "TsConfigInfo", "ts_config", "ts_project")

_KeywordPublicInfo = provider(
    doc = "Keyword references discovered in emitted public declarations.",
    fields = {"manifests": "Public declaration manifests from this target and its dependencies."},
)

def _dependency_manifests(deps):
    return [dep[_KeywordPublicInfo].manifests for dep in deps if _KeywordPublicInfo in dep]

def _run(ctx, command, output, files, outputs, mnemonic, extra_inputs = depset(), values = []):
    args = ctx.actions.args()
    args.use_param_file("@%s", use_always = True)
    args.set_param_file_format("multiline")
    args.add(command)
    args.add(output)
    args.add("--")
    args.add_all(files)
    args.add_all(values)
    js_binary_lib.run_binary_action(
        ctx,
        executable = ctx.attr.tool[DefaultInfo].files_to_run,
        arguments = [args],
        inputs = depset(files, transitive = [extra_inputs]),
        outputs = outputs,
        env = {"JS_BINARY__NO_CD_BINDIR": "1"},
        execution_requirements = {"no-remote": "1", "block-network": "1"},
        mnemonic = mnemonic,
    )

def _context_impl(ctx):
    source_manifest = ctx.actions.declare_file(ctx.label.name + ".source.json")
    srcs = [
        f
        for f in ctx.files.srcs
        if f.extension in ("ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "svelte")
    ]
    _run(ctx, "--bazel-extract", source_manifest, srcs, [source_manifest], "KeywordSource")

    directory = ctx.label.name
    types = [
        ctx.actions.declare_file(directory + "/" + filename)
        for filename in ["index.d.ts", "public.d.ts", "raw.d.ts"]
    ]
    metadata = ctx.actions.declare_file(directory + "/package.json")
    manifests = depset([source_manifest], transitive = _dependency_manifests(ctx.attr.deps))
    _run(ctx, "--bazel-types", metadata, manifests.to_list(), types + [metadata], "KeywordTypes")

    config = ctx.actions.declare_file(ctx.label.name + ".json")
    base_inputs = ctx.attr.base[TsConfigInfo].deps
    _run(
        ctx,
        "--bazel-config",
        config,
        [ctx.file.base, metadata],
        [config],
        "KeywordConfig",
        base_inputs,
        ["true" if ctx.attr.declaration else "false"],
    )
    return [
        DefaultInfo(files = depset([config])),
        TsConfigInfo(deps = depset([config], transitive = [base_inputs])),
        js_info(target = ctx.label, types = depset(types), transitive_types = depset(types + [metadata])),
    ]

_tool_attr = attr.label(executable = True, cfg = "exec", mandatory = True)
_context = rule(
    implementation = _context_impl,
    attrs = {
        "srcs": attr.label_list(allow_files = True),
        "deps": attr.label_list(),
        "base": attr.label(allow_single_file = [".json"], providers = [TsConfigInfo], mandatory = True),
        "declaration": attr.bool(mandatory = True),
        "tool": _tool_attr,
    },
)

def _library_impl(ctx):
    library = ctx.attr.library
    declared_types = [
        f
        for f in library[JsInfo].types.to_list()
        if f.basename.endswith(".d.ts") or f.basename.endswith(".d.mts") or f.basename.endswith(".d.cts")
    ]
    manifest = ctx.actions.declare_file(ctx.label.name + ".keyword-public.json")
    _run(ctx, "--bazel-extract", manifest, declared_types, [manifest], "KeywordPublic")
    groups = {key: getattr(library[OutputGroupInfo], key) for key in dir(library[OutputGroupInfo])}
    groups["_validation"] = depset([manifest], transitive = [groups.get("_validation", depset())])
    return [
        library[DefaultInfo],
        library[JsInfo],
        library[TsConfigInfo],
        OutputGroupInfo(**groups),
        _KeywordPublicInfo(manifests = depset([manifest], transitive = _dependency_manifests(ctx.attr.deps))),
    ]

_library = rule(
    implementation = _library_impl,
    attrs = {
        "library": attr.label(mandatory = True, providers = [JsInfo, TsConfigInfo]),
        "deps": attr.label_list(),
        "tool": _tool_attr,
    },
)

def keyword_ts_library(name, srcs, tsconfig, tool, deps = [], declaration = True, transpiler = "tsc", **kwargs):
    """Build a TypeScript library with generated keyword declarations.

    Args:
        name: Name of the public library target.
        srcs: Labels of the inputs to the TypeScript project and keyword extractor.
        tsconfig: Label of the base tsconfig.json or a rules_ts ts_config target.
        tool: Label of the js_binary that runs the keyword actions.
        deps: TypeScript dependencies of this target.
        declaration: Whether to emit TypeScript declarations.
        transpiler: The transpiler passed to ts_project.
        **kwargs: Additional ts_project attributes such as visibility or tags.
    """
    common = {
        key: kwargs[key]
        for key in ("testonly", "tags", "target_compatible_with")
        if key in kwargs
    }
    visibility = kwargs.pop("visibility", None)

    # ts_config copies an ordinary source config to the output tree and propagates
    # the declared inputs of a preexisting ts_config used as the base.
    ts_config(
        name = name + "_keyword_base",
        src = tsconfig,
        deps = [tsconfig],
        visibility = ["//visibility:private"],
        **common
    )
    _context(
        name = name + "_keyword_config",
        srcs = srcs,
        deps = deps,
        base = ":" + name + "_keyword_base",
        declaration = declaration,
        tool = tool,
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
        visibility = ["//visibility:private"],
        **kwargs
    )
    _library(
        name = name,
        library = ":" + name + "_ts",
        deps = deps,
        tool = tool,
        visibility = visibility,
        **common
    )
