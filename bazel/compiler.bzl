"""Use the workspace TypeScript selection with a lockfile-backed native runtime."""

load("@aspect_bazel_lib//lib:copy_file.bzl", "copy_file")
load("@aspect_bazel_lib//lib:directory_path.bzl", "directory_path")
load("@aspect_rules_js//js:defs.bzl", "js_binary")
load("@aspect_rules_js//js:providers.bzl", "JsInfo")
load(":version.bzl", "TYPESCRIPT_VERSION")

def _selected_target(ctx):
    for package in ctx.attr._workspace_typescript[JsInfo].npm_package_store_infos.to_list():
        if package.package == "typescript":
            return ctx.attr.locked if package.version == TYPESCRIPT_VERSION else ctx.attr.workspace
    fail("The rules_ts TypeScript link did not report its package version.")

def _compiler_directory_impl(ctx):
    return [DefaultInfo(files = _selected_target(ctx)[DefaultInfo].files)]

def _compiler_tool_impl(ctx):
    selected = _selected_target(ctx)
    info = selected[DefaultInfo]
    executable = info.files_to_run.executable
    suffix = "." + executable.extension if executable.extension else ""
    tool = ctx.actions.declare_file(ctx.label.name + suffix)
    ctx.actions.symlink(output = tool, target_file = executable, is_executable = True)
    return [
        DefaultInfo(
            executable = tool,
            runfiles = ctx.runfiles(files = [executable]).merge(info.default_runfiles),
        ),
        OutputGroupInfo(execroot_data_files = selected[OutputGroupInfo].execroot_data_files),
    ]

def _selection_attrs(allow_files = False):
    return {
        "locked": attr.label(allow_single_file = allow_files, mandatory = True),
        "workspace": attr.label(allow_single_file = allow_files, mandatory = True),
        "_workspace_typescript": attr.label(default = Label("@npm_typescript//:node_modules/typescript"), providers = [JsInfo]),
    }

_compiler_directory = rule(implementation = _compiler_directory_impl, attrs = _selection_attrs(True))
_compiler_tool = rule(implementation = _compiler_tool_impl, attrs = _selection_attrs(), executable = True)

def keyword_typescript_tools(name):
    """Bind the compiler, validator, and config reader to the same TypeScript package.

    Args:
        name: Prefix for the compiler, validator, and TypeScript directory targets.
    """
    directory_path(name = "locked_tsc_entry", directory = ":node_modules/typescript/dir", path = "bin/tsc")
    js_binary(name = "locked_tsc", entry_point = ":locked_tsc_entry", data = [":node_modules/typescript"])

    # rules_ts exports its validator source for constructing compiler repositories.
    # Install that same validator next to the lockfile-backed compiler.
    copy_file(
        name = "locked_validator_source",
        src = "@aspect_rules_ts//ts/private:ts_project_options_validator.cjs",
        out = "locked_ts_project_options_validator.cjs",
    )
    js_binary(name = "locked_validator", entry_point = ":locked_validator_source", data = [":node_modules/typescript"])

    _compiler_directory(
        name = name + "_typescript",
        locked = ":node_modules/typescript/dir",
        workspace = "@npm_typescript//:node_modules/typescript/dir",
        visibility = ["//visibility:public"],
    )
    _compiler_tool(
        name = name + "_tsc",
        locked = ":locked_tsc",
        workspace = "@npm_typescript//:tsc",
        visibility = ["//visibility:public"],
    )
    _compiler_tool(
        name = name + "_validator",
        locked = ":locked_validator",
        workspace = "@npm_typescript//:validator",
        visibility = ["//visibility:public"],
    )
