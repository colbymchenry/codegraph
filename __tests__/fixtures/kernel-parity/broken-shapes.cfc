/**
 * A bare-script component with errors in it, each one kept local.
 */
component extends="base.Service" implements="IOne,,ITwo" accessors="true" {

	property name="dao" inject="DAO";
	property string title;
	property numeric ;
	property models.Cache cache default=;

	import com.foo.Bar;
	import com.foo.;
	import ;

	variables.handler = function( evt ) { return onEvent( evt ; };
	variables.registry = { save: function( x ) { return persist( x ); }, load( id ) { return fetchIt( id ) }, : 1 };

	// a broken call between two good functions
	public string function first( required string name ) {
		var helper = new models.Helper( name );
		var x = createObject( "component", ).init();
		var y = createObject( type = , component = "models.Named" );
		var z = createObject( "component", "models.Other" ).go( ;
		include "views/header.cfm";
		include ;
		include template=;
		cfinclude( template = );
		cfinclude( "views/footer.cfm" ;
		variables.svc.save( ;
		arguments.svc.( 1 );
		local.thing.run();
		new ;
		new models.( 1 );
		a.();
		return helper.render( ) ) ;
	}

	/** second, after the broken one */
	private void function second() output=false {
		for ( var i = 1; i <= ; i++ ) {
			writeOutput( i );
		}
		try {
			throw( type = "x" ;
		} catch ( any e ) {
			rethrow;
		}
		var = 1;
		var f = function( { inner(); };
		var g = function() { ok(); };
		function ( a ) { nameless( a ); }
		function innerNamed() { deep(); }
		@a @b.c function decorated() { dec(); }
		<cfset tagged = tagCall()>
	}

	remote any function third( a, b c ) {
		return a.b.c( d.e( ) , [ 1, 2 ].len() );
	}

	function unterminated() {
		var s = "never ends;
		after();
	}

	function last() {
		lastCall(
}
