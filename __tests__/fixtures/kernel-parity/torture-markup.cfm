<!DOCTYPE html>
<!--- A page template: markup, hashes, scripts, queries and includes at the file's own scope. --->
<html>
<head>
	<title><cfoutput>#pageTitle()#</cfoutput></title>
	<script>var notCfml = callNot();</script>
	<!-- <cfset inHtmlComment()> -->
</head>
<body class="<cfoutput>#bodyClass()#</cfoutput>">
<cfparam name="url.page" default="#defaultPage()#">
<cfset rows = loadRows( url.page )>
<cfif arrayLen(rows) GT 0>
	<cfloop array="#rows#" item="row">
		<cfoutput><li>#row.title# — #formatRow( row )#</li></cfoutput>
	</cfloop>
<cfelseif showEmpty()>
	<p>Nothing <cfoutput>#emptyText()#</cfoutput></p>
</cfif>
<cfscript>
	function pageHelper( a ) {
		return format( a );
	}
	var shown = pageHelper( 1 );
	include "partials/side.cfm";
	data = queryExecute( "SELECT #col()# FROM t WHERE id = :id", { id: getId() } );
</cfscript>
<cfquery name="q" datasource="#dsn()#">
	SELECT * FROM t WHERE a = <cfqueryparam value="#paramA()#"> ORDER BY #sortCol()#
</cfquery>
<cfinclude template="partials/footer.cfm">
<CFINCLUDE TEMPLATE="partials/UPPER.cfm"/>
<cfinclude template='partials/single.cfm'>
<cfinclude template="">
<cfmodule template="mod.cfm" arg="#modArg()#">
<cftry>
	<cfset risky()>
	<cfcatch type="any"><cfset recover( cfcatch )></cfcatch>
</cftry>
<cfswitch expression="#which()#">
	<cfcase value="a"><cfset caseA()></cfcase>
	<cfdefaultcase><cfset caseDefault()></cfdefaultcase>
</cfswitch>
<p>𝒳𝒳 <cfoutput>#afterAstral()#</cfoutput> é</p>
</body>
</html>
