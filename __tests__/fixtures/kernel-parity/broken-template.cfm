<cfset before = start()>
<cfoutput>#header( title )#</cfoutput>

<cfscript>
	// a <cfscript> body with an error
	function pageHelper( a ) {
		return format( a ;
	}
	var shown = pageHelper( 1 );
	variables.svc.save( ;
</cfscript>

<cfquery name="users" datasource="#getDsn()#">
	SELECT id, name
	FROM users
	WHERE active = <cfqueryparam value="#isActive( )#" cfsqltype="cf_sql_bit">
	AND name LIKE '#lcase( prefix )#%'
	AND role = #trim( role ;
</cfquery>

<cfquery name="clean">
	SELECT * FROM t WHERE id = #getId()#
</cfquery>

<cfquery name="noSymbols">
	SELECT ( FROM WHERE = #
</cfquery>

<cfif check( x ) AND (>
	<cfset y = broken( >
</cfif>
<cfset after = finish()>
