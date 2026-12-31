//! Proc macros for `seamux-ipc`:
//! - `#[seamux_ipc::command]` generates a JSON-dispatched wrapper beside any
//!   sync or async Rust command function (matching Tauri's camelCase parameter
//!   convention, `AppHandle` injection, and `Channel<T>` extraction).
//! - `seamux_ipc::dispatch_handlers![...]` generates a command-name match table
//!   calling those generated wrappers.

use proc_macro::TokenStream;
use quote::{format_ident, quote};
use syn::parse::{Parse, ParseStream};
use syn::punctuated::Punctuated;
use syn::{parse_macro_input, FnArg, ItemFn, Pat, Path, ReturnType, Token, Type};

fn to_camel(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut cap = false;
    for ch in s.chars() {
        if ch == '_' {
            cap = true;
        } else if cap {
            out.extend(ch.to_uppercase());
            cap = false;
        } else {
            out.push(ch);
        }
    }
    out
}

fn last_segment_name(ty: &Type) -> Option<String> {
    match ty {
        Type::Path(tp) => tp.path.segments.last().map(|s| s.ident.to_string()),
        Type::Group(g) => last_segment_name(&g.elem),
        _ => None,
    }
}

fn returns_result(ret: &ReturnType) -> bool {
    match ret {
        ReturnType::Default => false,
        ReturnType::Type(_, ty) => last_segment_name(ty).as_deref() == Some("Result"),
    }
}

#[proc_macro_attribute]
pub fn command(_attr: TokenStream, item: TokenStream) -> TokenStream {
    let func = parse_macro_input!(item as ItemFn);
    let fn_name = &func.sig.ident;
    let wrapper_name = format_ident!("__seamux_cmd_{}", fn_name);
    let is_async = func.sig.asyncness.is_some();
    let is_result = returns_result(&func.sig.output);

    let mut arg_extractors = Vec::new();
    let mut call_args = Vec::new();

    for (idx, input) in func.sig.inputs.iter().enumerate() {
        let FnArg::Typed(pat_ty) = input else {
            return syn::Error::new_spanned(input, "seamux_ipc::command does not support self")
                .to_compile_error()
                .into();
        };
        let Pat::Ident(pat_ident) = &*pat_ty.pat else {
            return syn::Error::new_spanned(&pat_ty.pat, "seamux_ipc::command parameters must be identifiers")
                .to_compile_error()
                .into();
        };
        let raw_name = pat_ident.ident.to_string();
        let clean_name = raw_name.strip_prefix("r#").unwrap_or(&raw_name);
        let camel_name = to_camel(clean_name);
        let var = format_ident!("__arg_{}", idx);
        let ty = &pat_ty.ty;
        let seg = last_segment_name(ty);

        match seg.as_deref() {
            Some("AppHandle") => {
                arg_extractors.push(quote! {
                    let #var: #ty = __app.clone();
                });
            }
            Some("Channel") => {
                arg_extractors.push(quote! {
                    let #var: #ty = match ::seamux_ipc::extract_channel(&__args, #camel_name, #clean_name, &__app) {
                        ::std::result::Result::Ok(c) => c,
                        ::std::result::Result::Err(e) => return ::std::result::Result::Err(::serde_json::Value::String(e)),
                    };
                });
            }
            Some("Option") => {
                arg_extractors.push(quote! {
                    let #var: #ty = match ::seamux_ipc::extract_opt_arg(&__args, #camel_name, #clean_name) {
                        ::std::result::Result::Ok(v) => v,
                        ::std::result::Result::Err(e) => return ::std::result::Result::Err(::serde_json::Value::String(e)),
                    };
                });
            }
            _ => {
                arg_extractors.push(quote! {
                    let #var: #ty = match ::seamux_ipc::extract_arg(&__args, #camel_name, #clean_name) {
                        ::std::result::Result::Ok(v) => v,
                        ::std::result::Result::Err(e) => return ::std::result::Result::Err(::serde_json::Value::String(e)),
                    };
                });
            }
        }
        call_args.push(quote! { #var });
    }

    let call = if is_async {
        quote! { #fn_name(#(#call_args),*).await }
    } else {
        quote! { #fn_name(#(#call_args),*) }
    };

    let convert = if is_result {
        quote! {
            match __out {
                ::std::result::Result::Ok(__v) => ::serde_json::to_value(__v)
                    .map_err(|e| ::serde_json::Value::String(e.to_string())),
                ::std::result::Result::Err(__e) => ::std::result::Result::Err(
                    ::serde_json::to_value(__e).unwrap_or_else(|e| ::serde_json::Value::String(e.to_string()))
                ),
            }
        }
    } else {
        quote! {
            ::serde_json::to_value(__out)
                .map_err(|e| ::serde_json::Value::String(e.to_string()))
        }
    };

    let vis = match &func.vis {
        syn::Visibility::Public(_) => quote! { pub },
        _ => quote! { pub(crate) },
    };

    let expanded = quote! {
        #func

        #[doc(hidden)]
        #vis fn #wrapper_name(
            __app: ::seamux_ipc::AppHandle,
            __args: ::serde_json::Value,
        ) -> ::seamux_ipc::BoxFuture<'static, ::std::result::Result<::serde_json::Value, ::serde_json::Value>> {
            ::std::boxed::Box::pin(async move {
                #(#arg_extractors)*
                let __out = #call;
                #convert
            })
        }
    };
    expanded.into()
}

struct HandlerList {
    paths: Punctuated<Path, Token![,]>,
}

impl Parse for HandlerList {
    fn parse(input: ParseStream) -> syn::Result<Self> {
        let paths = Punctuated::parse_terminated(input)?;
        Ok(HandlerList { paths })
    }
}

#[proc_macro]
pub fn dispatch_handlers(input: TokenStream) -> TokenStream {
    let list = parse_macro_input!(input as HandlerList);
    let mut arms = Vec::new();
    for path in list.paths {
        let Some(last) = path.segments.last() else {
            return syn::Error::new_spanned(&path, "empty handler path")
                .to_compile_error()
                .into();
        };
        let cmd_str = last.ident.to_string();
        let mut wrapper_path = path.clone();
        let wrapper_ident = format_ident!("__seamux_cmd_{}", last.ident);
        wrapper_path.segments.last_mut().unwrap().ident = wrapper_ident;
        arms.push(quote! {
            #cmd_str => #wrapper_path(__app, __args),
        });
    }

    let expanded = quote! {
        |__app: ::seamux_ipc::AppHandle, __cmd: &str, __args: ::serde_json::Value| -> ::seamux_ipc::BoxFuture<'static, ::std::result::Result<::serde_json::Value, ::serde_json::Value>> {
            match __cmd {
                #(#arms)*
                _ => {
                    let __msg = ::std::format!("unknown command: {}", __cmd);
                    ::std::boxed::Box::pin(async move {
                        ::std::result::Result::Err(::serde_json::Value::String(__msg))
                    })
                }
            }
        }
    };
    expanded.into()
}
