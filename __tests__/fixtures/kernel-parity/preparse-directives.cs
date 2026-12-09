// Every shape of C#'s pre-parse hook (blankCsharpPreprocessorDirectives):
// conditional directives blanked at a line start, everything else kept.
#region Usings
using System;
#if NET8_0_OR_GREATER
using System.Text.Json;
#elif NETSTANDARD2_0
using Newtonsoft.Json;
#else
using System.Xml;
#endif
#endregion

namespace Torture.Directives
{
    #pragma warning disable CS0168
    #nullable enable
    public enum Kind
    {
        First,
#if DEBUG
        DebugOnly,
#endif
        Last,
    }

    public class Directives
    {
	#if TRACE
        public void Trace() { Log("trace"); }
	#endif
        #  if   SPACED
        public void Spaced() { Log("#if inside a string"); }
        #  endif   // a comment after the directive
        #ifdef NOT_A_DIRECTIVE
        #elseif NOT_ONE_EITHER
        #endregion_not
        /* #if in a comment */ public void InComment() { Log(@"
#if in a verbatim string at a line start
"); }
        public string Verbatim = @"#else";

#if A && (B || !C)
        public void Conditional() => Call();
#else
        public void Other() => Call();
#endif
    }
}
