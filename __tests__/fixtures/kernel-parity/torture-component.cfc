<!--- A tag-based component for the kernel's CFML document reader: every branch of the tag walk. --->
<cfcomponent name="Named" extends="base.Thing" implements="IOne, ,ITwo" output="false">

	<cfproperty name="dao" inject="model">
	<cfset variables.cache = createObject("component", "cache.Store").init()>
	<cfset init()>
	<cfinclude template="config/top.cfm">

	<cfscript>
		// component-level script: a variable and calls, no function
		var localVar = helper();
		variables.x = new models.Thing();
		this.y = make( "a#b()#c" );
	</cfscript>

	<cffunction name="getUsers" access="public" returntype="query">
		<cfargument name="active" type="boolean" default="#defaultActive()#">
		<cfset var q = "">
		<cfif arguments.active AND isValid("boolean", arguments.active)>
			<cfquery name="q" datasource="#getDsn()#">
				SELECT id, name
				FROM users
				WHERE active = <cfqueryparam value="#arguments.active#" cfsqltype="cf_sql_bit">
				AND name LIKE '#lcase(arguments.prefix)#%'
				<cfif len(arguments.role)>AND role = '#trim(arguments.role)#'</cfif>
			</cfquery>
		<cfelseif hasCache()>
			<cfreturn getCached().fetch()>
		<cfelse>
			<cfset fallback()>
		</cfif>
		<cfloop condition="hasNext() and #more()#">
			<cfset doNext()>
		</cfloop>
		<cfloop from="1" to="#count()#" index="i">
			<cfset step(i)>
		</cfloop>
		<cfinclude template="views/row.cfm">
		<cfinclude template="#dir#/row.cfm" />
		<cfscript>
			for ( var row in q ) {
				process( row );
			}
			local.svc = new models.Svc();
			variables.dao.save( row );
			function innerHelper() { return nested(); }
		</cfscript>
		<cfreturn q>
	</cffunction>

	<cffunction name="secret" access="private" returntype="">
		<cfset hidden()>
		<cffunction name="skipped">
			<cfset neverSeen()>
		</cffunction>
	</cffunction>

	<cffunction name=unquoted access=package>
		<cfset unq()>
	</cffunction>

	<cffunction name="remoteOne" access="remote" returnType="struct">
		<cfoutput>#format(now())# and ##escaped## and #a.b.c()#</cfoutput>
		<cfset café = smile😀()>
		<cfreturn {}>
	</cffunction>

	<cffunction name="">
		<cfset emptyName()>
	</cffunction>

	<cffunction>
		<cfset noName()>
	</cffunction>

	<cfsavecontent variable="s"><cfoutput>#inSave()#</cfoutput></cfsavecontent>

</cfcomponent>
<cfcomponent>
	<cffunction name="second"><cfset secondCall()></cffunction>
</cfcomponent>
