<cfsilent>
	<cffunction name="templateHelper">
		<cfreturn helped()>
	</cffunction>
</cfsilent>
<cfset title = getTitle()>
<cfoutput>
	<h1>#title# #formatDate(now())#</h1>
	<a href="#buildUrl('main.default')#">Home</a>
</cfoutput>
<cfscript>
	writeOutput( renderView( "main/header" ) );
	function scriptFn() { inScript(); }
	data = queryExecute( "SELECT 1" );
</cfscript>
<cfquery name="q" datasource="#application.dsn#">
	SELECT * FROM items WHERE owner = #session.user.getId()# ORDER BY #sortCol()#
</cfquery>
<cfinclude template="footer.cfm">
<cfinclude template="#dynamicFooter#">
<cfif isDefined("url.debug")>
	<cfdump var="#getDebug()#">
</cfif>
